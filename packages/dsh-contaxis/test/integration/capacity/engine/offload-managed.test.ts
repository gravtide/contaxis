import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence, extractRetainedUserEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { appendOffload, installImageOffloadHandler, installImageOffloadProjection, sendImage } from '../../../support/offload-fixture'
import { readFileThroughAgent, readFixtureLines, type ReadFixture } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const outputTokens = 128
const signal = () => new AbortController().signal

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

async function inducePressure(fixture: ReadFixture, agent: Agent, removableTokens: number, prompt: string) {
  const before = fixture.model.requests.at(-1)
  const model = agent.model.current()?.model
  assert.ok(before && model)
  const window = before.estimatedInputTokens - Math.ceil(removableTokens / 4)
  expect(window).toBeGreaterThan(0)
  const start = agent.session.seq
  const requests = fixture.model.requests.length
  try {
    fixture.model.setRoute(model, { contextWindow: window, maxInputTokens: window })
    await send(agent, prompt)
  } finally {
    fixture.model.setRoute(model, { contextWindow: 100_000 })
  }
  return { events: await agent.session.readEvents(start), start, requests, window }
}

function shownImage(messages: readonly { content: readonly { type: string; text?: string; offloaded?: boolean }[] }[]) {
  return messages.find((message) => message.content.some((block) => block.type === 'image'))
}

it('keeps an offloaded image in place through automatic pressure compaction and reopen', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const created = await fixture.create('offload-managed-pressure', capacityPresets.managed, { maxTokens: outputTokens })
    const { agent } = created
    const session = agent.session
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const meter = ctx.tokenMeter
    const { events, requests } = await inducePressure(fixture, agent, meter.estimateMessage(east.data.message), 'Continue after the image.')
    const adoption = events.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption, 'automatic pressure should select the independent closed turn')
    expect(adoption.data.shadowedSeqs).toContain(east.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(image.seq)

    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(session.surface.contentGeneration).toBe(session.surface.replaceGeneration + view.snapshot.offloads)
    expect(session.surface.nodes).toContain(image.seq)
    expect(view.snapshot.visible.find(({ seq }) => seq === image.seq)).toMatchObject({ role: 'user', images: 1, offloaded: [0], replaced: [] })
    expect(ctx.contaxisHost.read(session).snapshot).toMatchObject({ uncertain: true })

    expect(fixture.model.requests).toHaveLength(requests + 1)
    const delivered = fixture.model.requests.at(-1)
    expect(delivered).toMatchObject({ outcome: 'answer', purpose: undefined })
    expect(shownImage(delivered?.messages ?? [])?.content).toEqual([
      { type: 'text', text: 'An image of the sample paper.' },
      { type: 'image', offloaded: true, attachment: expect.any(Object) },
    ])
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const sources = await extractEvidence(session, [checkpoint.seq])
    expect(sources?.some(({ role, seq }) => role === 'tool' && seq === east.seq)).toBe(true)
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    expect(await extractRetainedUserEvidence(session, image.seq, signal())).toEqual([
      { seq: image.seq, block: 0, role: 'user', turn: expect.any(Number), text: 'An image of the sample paper.' },
    ])

    await ctx.sessions.flush(session)
    await created.dispose()
    const reopened = await fixture.resume(session.id, capacityPresets.managed)
    const restored = reopened.agent.session
    const reView = ctx.contaxisHost.readProjected(restored)
    assert.ok(reView.snapshot)
    expect(reView.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    const shape = (visible: readonly { seq: number; images: number; offloaded: readonly number[]; replaced: readonly number[] }[]) =>
      visible.map(({ seq, images, offloaded, replaced }) => [seq, images, offloaded, replaced])
    expect(shape(reView.snapshot.visible)).toEqual(shape(view.snapshot.visible))
    expect(restored.deriveMessages().some((message) => message.content.some((block) => block.type === 'image' && block.offloaded === true))).toBe(true)
    expect(await extractEvidence(restored, [checkpoint.seq])).toBeDefined()
  }, modules)
})

it('recovers a same-step provider overflow with an offloaded image kept in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const { agent } = await fixture.create('offload-managed-overflow', capacityPresets.managed)
    const { session } = agent
    await writeFile(join(fixture.workspace, 'review.log'), readFixtureLines.join('\n') + '\n')
    const image = await sendImage(agent, 'An image of the sample paper.')
    await readFileThroughAgent(model, agent, { file_path: 'review.log' }, 'Review the earlier report')
    const original = (await session.readEvents()).find(({ type }) => type === 'tool/result')
    assert.ok(original?.type === 'tool/result')
    await expect.poll(() => read(ctx, session).presented.get(original.seq)?.complete).toBe(true)
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const start = model.requests.length
    const limit = model.requests.at(-1)!.estimatedInputTokens + 80
    model.setRoute('fixture', { contextWindow: 100_000, maxInputTokens: limit })
    await send(agent, 'Continue the review under these additional constraints. '.repeat(44))

    const attempted = model.requests.slice(start)
    expect(attempted.map(({ outcome }) => outcome)).toEqual(['overflow', 'answer'])
    expect(attempted.every(({ purpose }) => purpose === undefined)).toBe(true)
    expect(attempted[1].estimatedInputTokens).toBeLessThan(attempted[0].estimatedInputTokens)
    const events = await session.readEvents()
    expect(events.filter(({ type }) => type === 'compaction/summary')).toHaveLength(1)
    const turn = events.filter((event) => event.type === 'turn/start').at(-1)!.data.turn
    expect(events.filter((event) => event.type === 'step/start' && event.data.turn === turn)).toHaveLength(1)

    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(session.surface.contentGeneration).toBe(session.surface.replaceGeneration + view.snapshot.offloads)
    expect(session.surface.nodes).toContain(image.seq)
    expect(shownImage(attempted[1].messages)?.content).toEqual([
      { type: 'text', text: 'An image of the sample paper.' },
      { type: 'image', offloaded: true, attachment: expect.any(Object) },
    ])
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    expect(await extractEvidence(session, [checkpoint.seq])).toBeDefined()
  }, modules)
})

it('compacts earlier history with /compact while keeping a later offloaded image in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    installImageOffloadHandler(ctx)
    const created = await fixture.create('offload-managed-manual', capacityPresets.managed, { maxTokens: outputTokens })
    const { agent } = created
    const session = agent.session
    const east = await recordRead(fixture, agent, 'east', '读取前期诊断', 55)
    const image = await sendImage(agent, '压缩后的附图说明')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    const base = { replace: session.surface.replaceGeneration, content: session.surface.contentGeneration }

    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind, compacted?.result.text).toBe('success')
    expect(session.surface.nodes).not.toContain(east.seq)
    expect(session.surface.nodes).toContain(image.seq)
    expect(session.surface.replaceGeneration).toBe(base.replace + 1)
    expect(session.surface.contentGeneration).toBe(base.content + 1)
    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(view.snapshot.visible.find(({ seq }) => seq === image.seq)).toMatchObject({ role: 'user', images: 1, offloaded: [0] })
    const checkpoint = await checkpointOf(session)
    const sources = await extractEvidence(session, [checkpoint.seq])
    expect(sources?.some(({ role, seq }) => role === 'tool' && seq === east.seq)).toBe(true)

    await send(agent, '压缩后的后续请求')
    const delivered = fixture.model.requests.at(-1)
    expect(shownImage(delivered?.messages ?? [])?.content).toEqual([
      { type: 'text', text: '压缩后的附图说明' },
      { type: 'image', offloaded: true, attachment: expect.any(Object) },
    ])
    expect(delivered?.messages.some((message) => message.source?.kind === 'compact-checkpoint')).toBe(true)

    await ctx.sessions.flush(session)
    await created.dispose()
    const reopened = await fixture.resume(session.id, capacityPresets.managed)
    expect(await extractEvidence(reopened.agent.session, [checkpoint.seq])).toBeDefined()
    expect(ctx.contaxisHost.readProjected(reopened.agent.session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  }, modules)
})

async function checkpointOf(session: Agent['session']) {
  const checkpoint = (await session.readEvents())
    .filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    .filter((event) => session.surface.nodes.includes(event.seq))
    .at(-1)
  assert.ok(checkpoint?.type === 'user/message')
  return checkpoint
}

it('compacts earlier history on a model switch while keeping an offloaded image in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-managed-switch', capacityPresets.managed, { maxTokens: outputTokens })
    const session = agent.session
    const image = await sendImage(agent, 'An image before the switch.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const window = model.requests.at(-1)!.estimatedInputTokens + 80
    model.setRoute('small', { contextWindow: window, maxInputTokens: window - outputTokens })
    agent.model.select({ provider: 'fixture', model: 'small' })
    const requests = model.requests.length
    await send(agent, 'Continue after switching routes.')

    expect(model.requests).toHaveLength(requests + 1)
    expect(model.requests.at(-1)).toMatchObject({ model: 'small', outcome: 'answer' })
    const events = await session.readEvents()
    const summary = events.find((event) => event.type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(east.seq)
    expect(summary.data.shadowedSeqs).not.toContain(image.seq)
    expect(session.surface.nodes).toContain(image.seq)
    const view = ctx.contaxisHost.readProjected(session)
    assert.ok(view.snapshot)
    expect(view.snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    expect(view.snapshot.visible.find(({ seq }) => seq === image.seq)).toMatchObject({ role: 'user', images: 1, offloaded: [0] })
    const checkpoint = await checkpointOf(session)
    expect((await extractEvidence(session, [checkpoint.seq]))?.some(({ seq }) => seq === east.seq)).toBe(true)
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
  }, modules)
})
