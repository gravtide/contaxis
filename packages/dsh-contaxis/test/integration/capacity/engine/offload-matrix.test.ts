import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence, extractRetainedUserEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import {
  appendOffload,
  imageContent,
  imageToolName,
  installImageOffloadHandler,
  installImageOffloadProjection,
  registerImageTool,
  sendImage,
} from '../../../support/offload-fixture'
import { readFileThroughAgent, type ReadFixture } from '../../../support/read-fixture'
import { record } from '../../../support/recovery-fixture'

const modules = { engine: ContaxisEngine, preset }
const outputTokens = 128
const imageAttachment = 'fixture-image' as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

function imageBlock(attachment: string = imageAttachment): ContentBlock {
  return { type: 'image', attachment: { attachmentId: attachment as typeof imageAttachment, mediaType: 'image/png', bytes: 4, width: 1, height: 1 } }
}

async function recordRead(fixture: ReadFixture, agent: Agent, name: string, prompt: string, lines = 55) {
  const file = name + '.log'
  const rows = Array.from({ length: lines }, (_, row) => `Reading ${row} from ${name}: the recorded diagnostic stayed within the local tolerance.`)
  await writeFile(join(fixture.workspace, file), rows.join('\n'))
  await readFileThroughAgent(fixture.model, agent, { file_path: file }, prompt)
  const result = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
  assert.ok(result?.type === 'tool/result' && !result.data.message.isError)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return result
}

async function checkpointOf(session: Agent['session']) {
  const checkpoint = (await session.readEvents())
    .filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    .filter((event) => session.surface.nodes.includes(event.seq))
    .at(-1)
  assert.ok(checkpoint?.type === 'user/message')
  return checkpoint
}

function shownImages(messages: readonly { content: readonly { type: string; offloaded?: boolean }[] }[]) {
  return messages.flatMap((message) => message.content.filter((block) => block.type === 'image'))
}

it('offloads the oldest retained image through the real request-error handler and retries the same step', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-handler', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const first = await sendImage(agent, '第一张附图', 'first-image')
    const second = await sendImage(agent, '第二张附图', 'second-image')
    const start = model.requests.length
    model.enqueue(agent, { outcome: 'offload', offloadImages: 1 }, { outcome: 'answer' })
    await send(agent, '继续请求')

    const attempted = model.requests.slice(start)
    expect(attempted.map(({ outcome }) => outcome)).toEqual(['offload', 'answer'])
    const offloads = (await session.readEvents()).filter((event) => event.type === 'image/offload')
    expect(offloads).toHaveLength(1)
    expect(offloads[0].data).toEqual({ targets: [{ seq: first.seq, imageIndexes: [0] }] })
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(view.snapshot.visible.find(({ seq }) => seq === first.seq)).toMatchObject({ images: 1, offloaded: [0] })
    expect(view.snapshot.visible.find(({ seq }) => seq === second.seq)).toMatchObject({ images: 1, offloaded: [] })
    const shown = shownImages(attempted[1].messages)
    expect(shown).toHaveLength(2)
    expect(shown[0]).toMatchObject({ type: 'image', offloaded: true })
    expect(shown[1].offloaded).toBeUndefined()
    const turn = (await session.readEvents()).filter((event) => event.type === 'turn/start').at(-1)!.data.turn
    const steps = (await session.readEvents()).filter((event) => event.type === 'step/start' && event.data.turn === turn)
    expect(steps).toHaveLength(1)
    await expect.poll(() => read(ctx, session).presented.get(first.seq)?.complete).toBe(false)
  }, modules)
})

it('keeps multi-index, batch, repeated and reattached offload facts consistent through replacements and reopen', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    registerImageTool(ctx)
    const created = await fixture.create('offload-matrix', capacityPresets.managed, { maxTokens: 4096 })
    const { agent } = created
    const session = agent.session
    const twin = createUserMessage({
      source: { kind: 'user' },
      content: [...imageContent('两张附图', 'first-attachment'), imageBlock('second-attachment')],
    })
    agent.followup(twin)
    await agent.whenIdle()
    const both = (await session.readEvents()).find((event) => event.type === 'user/message' && event.data.id === twin.id)
    assert.ok(both?.type === 'user/message')
    const reattach = await sendImage(agent, '重附同一附件', 'first-attachment')
    fixture.model.enqueue(agent, { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'matrix-read' } }, { outcome: 'answer' })
    await send(agent, '读取一个值')
    const tool = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'matrix-read').at(-1)
    assert.ok(tool?.type === 'tool/result')
    expect(tool.data.message.content).toEqual([
      { type: 'text', text: '代表内容的附图' },
      { type: 'image', attachment: expect.any(Object) },
    ])

    appendOffload(session, [{ seq: both.seq, imageIndexes: [1] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    appendOffload(session, [{ seq: both.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 2 })
    const mid = ctx.contaxisHost.readProjected(session)
    assert.ok(mid.snapshot)
    expect(mid.snapshot.visible.find(({ seq }) => seq === both.seq)).toMatchObject({ images: 2, offloaded: [0, 1] })
    expect(mid.snapshot.visible.find(({ seq }) => seq === reattach.seq)).toMatchObject({ images: 1, offloaded: [] })
    expect(mid.snapshot.visible.find(({ seq }) => seq === tool.seq)).toMatchObject({ role: 'tool', images: 1, offloaded: [] })
    appendOffload(session, [
      { seq: reattach.seq, imageIndexes: [0] },
      { seq: tool.seq, imageIndexes: [0] },
    ])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 3 })

    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, replacements: 0, offloads: 3 })
    expect(session.surface.contentGeneration).toBe(session.surface.replaceGeneration + view.snapshot.offloads)
    const node = (seq: number) => view.snapshot!.visible.find((item) => item.seq === seq)
    expect(node(both.seq)).toMatchObject({ role: 'user', images: 2, offloaded: [0, 1], replaced: [] })
    expect(node(reattach.seq)).toMatchObject({ role: 'user', images: 1, offloaded: [0] })
    expect(node(tool.seq)).toMatchObject({ role: 'tool', images: 1, offloaded: [0], replaced: [] })
    expect(view.snapshot.visible.some(({ seq }) => seq === both.seq) && view.snapshot.visible.some(({ seq }) => seq === reattach.seq)).toBe(true)

    const marks = (messages: readonly { role: string; content: readonly ContentBlock[] }[]) =>
      messages.map(({ role, content }) => [role, content.map((block) => (block.type === 'image' ? `image:${block.offloaded === true}` : block.type))])
    const derived = session.deriveMessages()
    expect(marks(derived)).toContainEqual(['user', ['text', 'image:true', 'image:true']])
    expect(marks(derived)).toContainEqual(['user', ['text', 'image:true']])
    expect(marks(derived)).toContainEqual(['tool', ['text', 'image:true']])

    await ctx.sessions.flush(session)
    await created.dispose()
    const reopened = await fixture.resume(session.id, capacityPresets.managed)
    const restored = reopened.agent.session
    const reView = ctx.contaxisHost.readProjected(restored)
    assert.ok(reView.snapshot)
    expect(reView.snapshot).toMatchObject({ uncertain: false, replacements: 0, offloads: 3 })
    const shape = (
      visible: readonly { seq: number; role: string; images: number; offloaded: readonly number[]; replaced: readonly number[]; sources: readonly number[] }[]
    ) => visible.map(({ seq, role, images, offloaded, replaced, sources }) => [seq, role, images, offloaded, replaced, sources])
    expect(shape(reView.snapshot.visible)).toEqual(shape(view.snapshot.visible))
    expect(marks(restored.deriveMessages())).toEqual(marks(derived))
  }, modules)
})

it('interleaves two replacements and two offloads without losing the verified marks', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    registerImageTool(ctx)
    const { agent } = await fixture.create('offload-interleave', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    fixture.model.enqueue(agent, { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'interleave-read' } }, { outcome: 'answer' })
    await send(agent, '读取一个值')
    const original = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'interleave-read').at(-1)
    assert.ok(original?.type === 'tool/result')
    const replaced1 = session.append(
      'tool/result',
      { ...original.data, message: { ...original.data.message, content: imageContent('第一次替换附图', 'first-attachment') } },
      { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] }
    )
    appendOffload(session, [{ seq: replaced1.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 1, contentGeneration: 2 })
    const replaced2 = session.append(
      'tool/result',
      { ...original.data, message: { ...original.data.message, content: imageContent('第二次替换附图', 'second-attachment') } },
      { surfaceOp: { op: 'replace', startSeq: replaced1.seq, endSeq: replaced1.seq }, sourceEventSeqs: [replaced1.seq] }
    )
    appendOffload(session, [{ seq: replaced2.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 2, contentGeneration: 4 })

    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, replacements: 2, offloads: 2 })
    const node = (seq: number) => view.snapshot!.visible.find((item) => item.seq === seq)
    expect(node(original.seq)).toBeUndefined()
    expect(node(replaced1.seq)).toBeUndefined()
    expect(node(replaced2.seq)).toMatchObject({ role: 'tool', images: 1, offloaded: [0], replaced: [replaced1.seq] })
    expect(view.snapshot.visible.some(({ seq }) => seq === replaced2.seq)).toBe(true)
  }, modules)
})

it('keeps an offloaded image-bearing tool replacement locked while /compact removes the later closed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    registerImageTool(ctx)
    const { agent } = await fixture.create('offload-tool-lock', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    fixture.model.enqueue(agent, { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'offload-tool-matrix' } }, { outcome: 'answer' })
    await send(agent, '读取一个值')
    const result = (await session.readEvents())
      .filter((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'offload-tool-matrix')
      .at(-1)
    assert.ok(result?.type === 'tool/result')
    appendOffload(session, [{ seq: result.seq, imageIndexes: [0] }])
    const east = await recordRead(fixture, agent, 'east', '读取前期诊断', 55)
    const surfaceBefore = ctx.tokenMeter.measure(session).surfaceTokens

    const compacted = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(compacted?.result.kind, compacted?.result.text).toBe('success')
    expect(session.surface.nodes).not.toContain(east.seq)
    expect(session.surface.nodes).toContain(result.seq)
    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(view.snapshot.visible.find(({ seq }) => seq === result.seq)).toMatchObject({
      role: 'tool',
      images: 1,
      offloaded: [0],
      replaced: [],
    })
    const checkpoint = await checkpointOf(session)
    const sources = await extractEvidence(session, [checkpoint.seq])
    expect(sources?.some(({ role, seq }) => role === 'tool' && seq === east.seq)).toBe(true)
    expect(sources?.some(({ seq }) => seq === result.seq)).toBe(false)
    expect(ctx.tokenMeter.measure(session).surfaceTokens).toBeLessThan(surfaceBefore)

    await send(agent, '后续文本请求')
    const delivered = fixture.model.requests.at(-1)
    const shown = delivered?.messages.find((message) => message.content.some((block) => block.type === 'image'))
    expect(shown?.content).toEqual([
      { type: 'text', text: '代表内容的附图' },
      { type: 'image', offloaded: true, attachment: expect.any(Object) },
    ])
  }, modules)
})

it.each(['offloaded', 'plain'] as const)('refuses a cut that would summarize an instruction revised by a retained image caption (%s)', async (mode) => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-revision-' + mode, capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    const initial = 'For rehearsal only, use blue labels.'
    const replacement = 'For rehearsal only, use orange labels.'
    await send(agent, initial)
    await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const correction = `Correction: replace my earlier instruction "${initial}" with "${replacement}".`
    const message = createUserMessage({ source: { kind: 'user' }, content: imageContent(correction) })
    agent.followup(message)
    await agent.whenIdle()
    const image = (await session.readEvents()).find((event) => event.type === 'user/message' && event.data.id === message.id)
    assert.ok(image?.type === 'user/message')
    if (mode === 'offloaded') appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const before = [...session.surface.nodes]
    const compacted = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(compacted?.result.kind).toBe('error')
    expect(session.surface.nodes).toEqual(before)
    expect((await session.readEvents()).some((event) => event.type === 'compaction/summary')).toBe(false)
    if (mode === 'offloaded') {
      const view = ctx.contaxisHost.readProjected(session)
      assert.ok(view.snapshot)
      expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
      expect(await extractRetainedUserEvidence(session, image.seq, new AbortController().signal)).toEqual([
        { seq: image.seq, block: 0, role: 'user', turn: expect.any(Number), text: correction },
      ])
    }
  }, modules)
})

it('compacts past a retained image message whose caption does not revise summarized material', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-caption', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    await send(agent, 'For rehearsal only, use blue labels.')
    const opening = (await session.readEvents()).find(
      (event) =>
        event.type === 'user/message' &&
        event.data.source.kind === 'user' &&
        event.data.content.some((block) => block.type === 'text' && block.text === 'For rehearsal only, use blue labels.')
    )
    assert.ok(opening?.type === 'user/message')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const caption = createUserMessage({ source: { kind: 'user' }, content: imageContent('附图说明：仅展示仪表盘。') })
    agent.followup(caption)
    await agent.whenIdle()
    const image = (await session.readEvents()).find((event) => event.type === 'user/message' && event.data.id === caption.id)
    assert.ok(image?.type === 'user/message')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const compacted = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(compacted?.result.kind, compacted?.result.text).toBe('success')
    expect(session.surface.nodes).toContain(image.seq)
    expect(session.surface.nodes).not.toContain(opening.seq)
    const checkpoint = await checkpointOf(session)
    expect((await extractEvidence(session, [checkpoint.seq]))?.some(({ seq }) => seq === east.seq)).toBe(true)
    expect((await extractEvidence(session, [checkpoint.seq]))?.some(({ seq }) => seq === opening.seq)).toBe(true)
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  }, modules)
})

it('keeps a concurrent offload appended during the commit flush and does not adopt the stale cut', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-flush-concurrent', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    const east = await recordRead(fixture, agent, 'east', '读取前期诊断', 55)
    const image = await sendImage(agent, '并发卸载的附图说明')
    let done = false
    const stop = ctx.on('session/flush', (subject) => {
      if (subject !== session || done) return
      done = true
      appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    })
    const compacted = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal).finally(stop)
    expect(done).toBe(true)
    expect(compacted?.result.kind).toBe('error')
    expect((await session.readEvents()).some((event) => event.type === 'compaction/summary')).toBe(false)
    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    expect(session.surface.nodes).toContain(east.seq)
    expect(session.surface.nodes).toContain(image.seq)

    const retry = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(retry?.result.kind, retry?.result.text).toBe('success')
    expect(session.surface.nodes).not.toContain(east.seq)
    expect(session.surface.nodes).toContain(image.seq)
    expect((await session.readEvents()).filter((event) => event.type === 'image/offload')).toHaveLength(1)
    expect(session.surface.contentGeneration).toBe(session.surface.replaceGeneration + 1)
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  }, modules)
})

it('reconciles an offload appended after adoption without replaying the compaction', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-after-adopt', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const before = model.requests.at(-1)!
    const window = before.estimatedInputTokens - Math.ceil(ctx.tokenMeter.estimateMessage(east.data.message) / 4)
    let summary = false
    let appended = false
    const stopEvent = ctx.on('session/event', (owner, event) => {
      if (owner === session && event.type === 'compaction/summary') summary = true
    })
    const stopFlush = ctx.on('session/flush', (owner) => {
      if (owner !== session || !summary || appended) return
      appended = true
      appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    })
    const start = session.seq
    try {
      model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
      await send(agent, 'Continue after the image.')
    } finally {
      stopFlush()
      stopEvent()
      model.setRoute('fixture', { contextWindow: 100_000 })
    }
    expect(appended).toBe(true)
    const events = await session.readEvents(start)
    expect(events.filter((event) => event.type === 'compaction/summary')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'compaction/start')).toHaveLength(1)
    const offloadEvent = events.find((event) => event.type === 'image/offload')
    assert.ok(offloadEvent)
    const summaryEvent = events.find((event) => event.type === 'compaction/summary')
    assert.ok(summaryEvent && offloadEvent.seq > summaryEvent.seq)
    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(session.surface.contentGeneration).toBe(session.surface.replaceGeneration + view.snapshot.offloads)
    expect(session.surface.nodes).toContain(image.seq)
    const delivered = model.requests.at(-1)
    expect(delivered?.messages.some((message) => message.source?.kind === 'compact-checkpoint')).toBe(true)
    const shown = delivered?.messages.find((message) => message.content.some((block) => block.type === 'image'))
    expect(shown?.content).toEqual([
      { type: 'text', text: 'An image of the sample paper.' },
      { type: 'image', offloaded: true, attachment: expect.any(Object) },
    ])
  }, modules)
})

it('refuses to summarize an offloaded image tool result once no presentation receipt survives reopen', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    registerImageTool(ctx)
    const created = await fixture.create('offload-no-proof', capacityPresets.managed, { maxTokens: outputTokens })
    const { agent } = created
    const session = agent.session
    fixture.model.enqueue(agent, { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'proof-read' } }, { outcome: 'answer' })
    await send(agent, '读取一个值')
    const result = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'proof-read').at(-1)
    assert.ok(result?.type === 'tool/result')
    appendOffload(session, [{ seq: result.seq, imageIndexes: [0] }])
    await ctx.sessions.flush(session)
    await created.dispose()
    const reopened = await fixture.resume(session.id, capacityPresets.managed)
    const restored = reopened.agent.session
    expect(read(ctx, restored).presented.size).toBe(0)
    const before = [...restored.surface.nodes]
    const compacted = await ctx.commands.execute(reopened.agent, '/compact', [], new AbortController().signal)
    expect(compacted?.result.kind).toBe('error')
    expect(compacted?.result.text).toMatch(new RegExp(`^Contaxis: The selected history includes content Contaxis keeps in place at events #${result.seq}\\b`))
    expect(restored.surface.nodes).toEqual(before)
    expect((await restored.readEvents()).some((event) => event.type === 'compaction/summary')).toBe(false)
    expect(ctx.contaxisHost.readProjected(restored).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  }, modules)
})

it('refuses evidence and compaction when an unknown projection rewrites a visible node', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    ctx.sessions.registerMessageProjection({
      type: 'fixture/text-rewrite',
      project(event, context) {
        const data = event.data as unknown as { seq: SessionSeq }
        const source = context.events[data.seq - context.baseSeq]
        const message = context.messages.get(data.seq) ?? (source?.type === 'user/message' ? source.data : undefined)
        if (!message) return new Map()
        return new Map([
          [
            data.seq,
            {
              ...message,
              content: message.content.map((block) => (block.type === 'text' ? { ...block, text: block.text + ' (改写)' } : block)),
            },
          ],
        ])
      },
    })
    const { agent } = await fixture.create('offload-unknown-projection', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    await send(agent, '第一轮文本请求')
    const image = await sendImage(agent, '未计代次的附图文字')
    const opening = (await session.readEvents()).find(
      (event) =>
        event.type === 'user/message' &&
        event.data.source.kind === 'user' &&
        event.data.content.some((block) => block.type === 'text' && block.text === '第一轮文本请求')
    )
    assert.ok(opening?.type === 'user/message')
    session.append('fixture/text-rewrite', { seq: SessionSeq(image.seq) })
    // The host counts the unknown projected change in contentGeneration; this ledger cannot.
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    expect(session.deriveMessages().some((message) => message.content.some((block) => block.type === 'text' && block.text.endsWith(' (改写)')))).toBe(true)
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: true })
    expect(ctx.contaxisHost.read(session).snapshot).toMatchObject({ uncertain: true })

    await expect(extractEvidence(session, [opening.seq], new AbortController().signal)).resolves.toBeUndefined()
    await expect(extractRetainedUserEvidence(session, image.seq, new AbortController().signal)).resolves.toBeUndefined()
    const before = [...session.surface.nodes]
    const compacted = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(compacted?.result.kind).toBe('error')
    expect(session.surface.nodes).toEqual(before)
    expect((await session.readEvents()).some((event) => event.type === 'compaction/summary')).toBe(false)
  }, modules)
})

it('refuses manual compaction while a verification obligation stays unresolved after an offload', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-verification-gate', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    await writeFile(join(fixture.workspace, 'record.txt'), record(0))
    await send(agent, '验收依据采用首次读取 record.txt 的第 16 行。')
    await readFileThroughAgent(fixture.model, agent, { file_path: 'record.txt' }, '读取记录')
    const east = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
    assert.ok(east?.type === 'tool/result')
    await expect.poll(() => read(ctx, session).presented.get(east.seq)?.complete).toBe(true)
    const image = await sendImage(agent, '验证附图说明')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })

    const before = [...session.surface.nodes]
    const compacted = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(compacted?.result.kind).toBe('error')
    expect(compacted?.result.text).toContain('The session changed or its protected context could not be verified')
    expect(session.surface.nodes).toEqual(before)
    expect((await session.readEvents()).some((event) => event.type === 'compaction/summary')).toBe(false)
  }, modules)
})
