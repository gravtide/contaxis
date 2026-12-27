import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, traceCapacityRequests, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }

it('prices the new target and compacts before committing the current user input', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('managed-switch', capacityPresets.managed, { maxTokens: 128 })
    const { session } = agent
    await writeFile(join(workspace, 'review.txt'), readFixtureLines.join('\n') + '\n')
    await readFileThroughAgent(model, agent, { file_path: 'review.txt' })
    const tool = (await session.readEvents()).find(({ type }) => type === 'tool/result')!
    await expect.poll(() => read(ctx, session).presented.get(tool.seq)?.complete).toBe(true)
    const window = model.requests[1].estimatedInputTokens + 80
    model.setRoute('small', { contextWindow: window, maxInputTokens: window - 128 })
    agent.model.select({ provider: 'fixture', model: 'small' })
    const { trace } = traceCapacityRequests(ctx, agent)
    const input = 'Continue the review with these current constraints. '.repeat(22)
    await send(agent, input)

    expect(model.requests.map(({ model, outcome }) => [model, outcome])).toEqual([
      ['fixture', 'tool'],
      ['fixture', 'answer'],
      ['small', 'answer'],
    ])
    expect(model.requests.at(-1)).toMatchObject({ maxTokens: 128 })
    expect(trace.map(({ kind }) => kind)).toEqual(['pre-step', 'request', 'stream'])
    const events = await session.readEvents()
    const summary = events.find((event) => event.type === 'compaction/summary')
    const natural = events.find(
      (event) =>
        event.type === 'user/message' && event.data.source.kind === 'user' && event.data.content.some((block) => block.type === 'text' && block.text === input)
    )
    if (summary?.type !== 'compaction/summary') throw new Error('Expected a verified compaction summary')
    expect(summary.data.shadowedSeqs).toContain(tool.seq)
    expect(natural?.seq).toBeGreaterThan(summary.seq)
  }, modules)
})

it('returns the original claim to the inbox when a smaller route has no safe capacity', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('switch-no-fit', capacityPresets.managed, { maxTokens: 128 })
    const { session } = agent
    await send(agent, 'The active project is ready for a follow-up.')
    model.setRoute('too-small', { contextWindow: 160, maxInputTokens: 32 })
    agent.model.select({ provider: 'fixture', model: 'too-small' })
    const input = 'Keep this request queued as one exact user submission. '.repeat(12)
    await send(agent, input)
    const stopped = await session.readEvents()
    expect(model.requests).toHaveLength(1)
    expect(stopped.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED' } } } })
    expect(session.requestHeader()?.config.model).toBe('fixture')
    expect(stopped.filter((event) => event.type === 'step/start' && event.data.turn === 2)).toEqual([])
    expect(agent.inbox.nextTurn).toEqual([expect.objectContaining({ content: [{ type: 'text', text: input }] })])
    const pending = agent.inbox.nextTurn[0]
    agent.model.select({ provider: 'fixture', model: 'fixture' })
    await send(agent, 'Continue after switching back.')
    expect(model.requests[1].messages).toContainEqual(pending)
    const log = await session.readEvents()
    expect(log.filter((event) => event.type === 'user/message' && event.data.id === pending.id)).toHaveLength(1)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(read(ctx, session).snapshot.uncertain).toBe(false)
  }, modules)
})

it('keeps prior and new originals verifiable through consecutive route changes', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('managed-switch-chain', capacityPresets.managed)
    const { session } = agent
    const originals: number[] = []
    for (let batch = 0; batch < 2; batch++) {
      agent.model.select({ provider: 'fixture', model: 'fixture' })
      const file = 'source-' + batch + '.txt'
      await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
      await readFileThroughAgent(model, agent, { file_path: file }, 'Read the next project report.')
      const results = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
      const original = results.at(-1)!
      originals.push(original.seq)
      await expect.poll(() => read(ctx, session).presented.get(original.seq)?.complete).toBe(true)
      const small = 'small-' + batch
      const window = model.requests.at(-1)!.estimatedInputTokens + 80
      model.setRoute(small, { contextWindow: window, maxInputTokens: window })
      agent.model.select({ provider: 'fixture', model: small })
      await send(agent, 'Current work belongs to the new review and must remain in context. '.repeat(24))
      expect(model.requests.at(-1)).toMatchObject({ model: small, outcome: 'answer' })
    }
    const view = read(ctx, session).snapshot
    const events = await session.readEvents()
    const summaries = events.filter((event) => event.type === 'compaction/summary')
    expect(summaries).toHaveLength(2)
    const checkpoints = events.filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    const visible = view.visible.filter((node) => checkpoints.some((checkpoint) => checkpoint.seq === node.seq))
    const recovered = new Set<number>()
    for (const node of visible) {
      const sources = await extractEvidence(session, [node.seq])
      expect(sources?.length).toBeGreaterThan(0)
      for (const { seq } of sources ?? []) recovered.add(seq)
    }
    expect([...recovered]).toEqual(expect.arrayContaining(originals))
  }, modules)
})
