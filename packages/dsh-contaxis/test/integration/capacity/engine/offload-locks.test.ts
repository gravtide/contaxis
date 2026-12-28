import assert from 'node:assert/strict'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { capacityCuts } from '../../../../src/dsh/capacity/capacity'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { inPlaceHistoryKind } from '../../../../src/dsh/engine/engine-selection'
import * as preset from '../../../../src/dsh/preset'
import { offloadLookup } from '../../../../src/session/offloads'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { appendOffload, imageContent, installImageOffloadHandler, installImageOffloadProjection, sendImage } from '../../../support/offload-fixture'

const modules = { engine: ContaxisEngine, preset }
const outputTokens = 64

async function eventAt(session: Session, seq: number): Promise<SessionEvent> {
  const [event] = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
  assert.ok(event && event.seq === seq)
  return event
}

it('locks verified offloaded nodes in place and enumerates independent earlier cuts', async () => {
  await withCapacityFixture(async ({ ctx, create }) => {
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await create('offload-locks', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    await send(agent, '第一轮文本请求')
    const image = await sendImage(agent, '第二轮附图请求')
    await send(agent, '第三轮文本请求')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })

    const strict = ctx.contaxisHost.read(session)
    expect(strict.snapshot).toMatchObject({ uncertain: true })
    const strictInPlace = new Set<number>()
    await expect(capacityCuts(ctx, agent, strict, undefined, [], true, undefined, true, new Set(), strictInPlace)).resolves.toEqual([])
    expect(strictInPlace.size).toBe(0)

    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    const hostContexts = new Set<number>()
    const inPlace = new Set<number>()
    const cuts = await capacityCuts(ctx, agent, view, undefined, [], true, undefined, true, hostContexts, inPlace)
    assert.ok(cuts)
    expect(inPlace.has(image.seq)).toBe(true)
    expect(cuts.length).toBeGreaterThan(0)
    expect(cuts.every((cut) => !cut.removed.includes(image.seq))).toBe(true)
    expect(cuts.some((cut) => cut.startSeq < image.seq)).toBe(true)
    expect(cuts.some((cut) => cut.startSeq === image.seq)).toBe(false)
    expect(cuts.some((cut) => cut.startSeq > image.seq)).toBe(true)

    const imageEvent = await eventAt(session, image.seq)
    expect(inPlaceHistoryKind(session, imageEvent, offloadLookup(view.snapshot))).toBe('in-place-content')
    expect(inPlaceHistoryKind(session, imageEvent)).toBeUndefined()
    expect(inPlaceHistoryKind(session, imageEvent, () => [0, 1])).toBeUndefined()
  }, modules)
})

it('refuses the Basic manual range that crosses a verified offloaded node with its confirmed blocker', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-manual', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    const image = await sendImage(agent, '唯一附图轮次')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    const before = [...session.surface.nodes]
    const from = session.seq
    const unknown = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(unknown?.result).toMatchObject({ kind: 'error' })
    expect(unknown?.result.text).toMatch(new RegExp('^Contaxis: The selected history includes content Contaxis keeps in place at events #' + image.seq + '\\b'))
    expect(unknown?.result.text).toContain('Continue the conversation so a later closed turn can be compacted without it.')
    const events = await session.readEvents(from)
    expect(events.map(({ type }) => type)).toEqual(['command/run', 'compaction/start', 'compaction/end', 'command/done'])
    expect(session.surface.nodes).toEqual(before)
  }, modules)
})

it('locks an offloaded replacement tool result by its verified target sequence and surface representative', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-replacement', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    const readCall = { name: 'fixture_read', arguments: {}, callId: 'offload-read' }
    fixture.model.enqueue(agent, { outcome: 'tool', tool: readCall }, { outcome: 'answer' })
    await send(agent, '读取一个值')
    const original = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
    assert.ok(original?.type === 'tool/result')
    const content: ContentBlock[] = imageContent('保留的代表内容')
    const replacement = session.append(
      'tool/result',
      { ...original.data, message: { ...original.data.message, content } },
      {
        surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
        sourceEventSeqs: [original.seq],
      }
    )
    appendOffload(session, [{ seq: replacement.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 1, contentGeneration: 2 })

    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1, replacements: 1 })
    expect(view.snapshot.visible.find(({ seq }) => seq === replacement.seq)).toMatchObject({
      role: 'tool',
      images: 1,
      offloaded: [0],
      replaced: [original.seq],
    })
    const replacementEvent = await eventAt(session, replacement.seq)
    expect(inPlaceHistoryKind(session, replacementEvent, offloadLookup(view.snapshot))).toBe('in-place-content')
    expect(inPlaceHistoryKind(session, replacementEvent)).toBeUndefined()
    const inPlace = new Set<number>()
    const cuts = await capacityCuts(ctx, agent, view, undefined, [], true, undefined, true, new Set(), inPlace)
    assert.ok(cuts)
    expect(inPlace.has(replacement.seq)).toBe(true)
    expect(cuts.every((cut) => !cut.removed.includes(replacement.seq))).toBe(true)

    const shadowed = session.append(
      'tool/result',
      { ...original.data, message: { ...original.data.message, content: [{ type: 'text', text: '后的摘要' }] } },
      {
        surfaceOp: { op: 'replace', startSeq: replacement.seq, endSeq: replacement.seq },
        sourceEventSeqs: [replacement.seq],
      }
    )
    expect(session.surface).toMatchObject({ replaceGeneration: 2, contentGeneration: 3 })
    const next = ctx.contaxisHost.readProjected(session)
    assert.ok(next.snapshot)
    expect(next.snapshot).toMatchObject({ uncertain: false, offloads: 1, replacements: 2 })
    expect(next.snapshot.visible.some(({ seq }) => seq === replacement.seq)).toBe(false)
    expect(inPlaceHistoryKind(session, replacementEvent, offloadLookup(next.snapshot))).toBeUndefined()
    const shadowedEvent = await eventAt(session, shadowed.seq)
    expect(inPlaceHistoryKind(session, shadowedEvent, offloadLookup(next.snapshot))).toBeUndefined()
  }, modules)
})

it('keeps local management strict for an offloaded session', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    installImageOffloadProjection(ctx)
    const { agent } = await create('offload-local', capacityPresets.local, { maxTokens: 4096 })
    const session = agent.session
    const image = await sendImage(agent, '本地管理的图片')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    await send(agent, '继续一轮文本')
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    expect(ctx.contaxisHost.read(session).snapshot).toMatchObject({ uncertain: true })
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(read(ctx, session).snapshot.visible.some(({ seq }) => seq === image.seq)).toBe(true)
    const events = await session.readEvents()
    expect(events.some((event) => event.type === 'compaction/summary')).toBe(false)
    const request = model.requests.at(-1)
    assert.ok(request)
    const shown = request.messages.find((message) => message.content.some((block) => block.type === 'image'))
    assert.ok(shown)
    expect(shown.content.some((block) => block.type === 'image' && block.offloaded === true)).toBe(true)
  })
})
