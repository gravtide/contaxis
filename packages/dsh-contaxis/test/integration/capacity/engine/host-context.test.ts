import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, type ReadFixture } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const outputTokens = 128
const hostKinds = ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context'] as const

function hostMessage(kind: (typeof hostKinds)[number]): UserMessage {
  const text = `Host context for ${kind}.`
  const source =
    kind === 'agent-instructions'
      ? {
          kind,
          form: 'instructions',
          baseline: true,
          baselineIdentity: 'fixture',
          changes: [{ action: 'set', scope: 'project', path: 'AGENTS.md', digest: 'd' }],
        }
      : kind === 'skill-catalog'
        ? { kind, form: 'catalog', entries: [{ name: 'fixture-skill', description: 'Fixture guidance.' }] }
        : { kind, form: 'snapshot', sections: [{ name: kind, text }] }
  return createUserMessage({ content: [{ type: 'text', text }], source: source as unknown as UserMessage['source'] })
}

/** Return the first step decision with DSH Standard's appended host context after the user input. */
function injectStandardHostContext(ctx: ReadFixture['ctx'], agent: Agent) {
  let injected = false
  return ctx.on(
    'agent/pre-step',
    async ({ agent: subject }, next) => {
      const decision = await next()
      if (subject !== agent || decision.kind !== 'enter' || injected) return decision
      injected = true
      return { ...decision, messages: [...decision.messages, ...hostKinds.map(hostMessage)] }
    },
    { prepend: true }
  )
}

async function recordRead(fixture: ReadFixture, agent: Agent, name: string, prompt: string, lines = 55) {
  const file = name + '.log'
  const rows = Array.from({ length: lines }, (_, row) =>
    row === 11 ? `status=FAIL target=${name} evidence=RUN-342` : `Reading ${row} from ${name}: the recorded diagnostic stayed within the local tolerance.`
  )
  await writeFile(join(fixture.workspace, file), rows.join('\n'))
  await readFileThroughAgent(fixture.model, agent, { file_path: file }, prompt)
  const result = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
  assert.ok(result?.type === 'tool/result' && !result.data.message.isError)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return result
}

async function hostHistory(fixture: ReadFixture, id: string) {
  fixture.ctx.systemPrompt.context({ name: 'fixture-host-context', order: 1, text: 'Runtime fixture context.', required: true })
  const handle = await fixture.create(id, capacityPresets.managed, { maxTokens: outputTokens })
  const { session } = handle.agent
  injectStandardHostContext(fixture.ctx, handle.agent)
  await send(handle.agent, 'First request.')
  const events = await session.readEvents()
  const firstEnd = events.find((event) => event.type === 'turn/end' && event.data.turn === 1)
  assert.ok(firstEnd)
  const systemNodes = new Set(session.surface.systemNodes.map(({ seq }) => seq))
  const firstNodes = session.surface.nodes.filter((seq) => seq <= firstEnd.seq && !systemNodes.has(seq))
  const injectedEvents = events.flatMap((event) =>
    event.type === 'user/message' && hostKinds.includes(event.data.source.kind as (typeof hostKinds)[number]) ? [event] : []
  )
  const injected = injectedEvents.map((event) => event.seq)
  expect(new Set(injectedEvents.map((event) => event.data.source.kind))).toEqual(new Set(hostKinds))
  expect(injected).toHaveLength(hostKinds.length)
  expect(injected.every((seq) => firstNodes.includes(seq))).toBe(true)
  const east = await recordRead(fixture, handle.agent, 'east', 'Review the eastern runner.', 55)
  const west = await recordRead(fixture, handle.agent, 'west', 'Review the western runner.', 55)
  return { ...handle, firstNodes, injected, east, west }
}

function retainedInOrder(nodes: readonly number[], expected: readonly number[]) {
  const positions = expected.map((seq) => nodes.indexOf(seq as never))
  expect(positions.every((index) => index >= 0)).toBe(true)
  expect([...positions].sort((left, right) => left - right)).toEqual(positions)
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

it('keeps host context in place and compacts a later closed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, firstNodes, injected, east, west } = await hostHistory(fixture, 'host-manual')
    const before = [...agent.session.surface.nodes]
    const result = await fixture.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(result?.result.kind).toBe('success')
    const events = await agent.session.readEvents()
    const summary = events.filter((event) => event.type === 'compaction/summary').at(-1)
    assert.ok(summary)
    expect(summary.data.shadowedSeqs).toEqual(expect.arrayContaining([east.seq, west.seq]))
    expect(summary.data.shadowedSeqs.some((seq) => firstNodes.includes(seq))).toBe(false)
    const nodes = [...agent.session.surface.nodes]
    retainedInOrder(nodes, firstNodes)
    expect(nodes).toEqual(expect.arrayContaining(injected))
    expect(nodes).not.toEqual(before)
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const verified = await extractEvidence(agent.session, [checkpoint.seq])
    expect(verified?.filter(({ role }) => role === 'tool').map(({ seq }) => seq)).toEqual([east.seq, west.seq])
  }, modules)
})

it('compacts a later closed turn under automatic pressure and preserves host context in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, firstNodes, injected, east, west } = await hostHistory(fixture, 'host-auto')
    const meter = fixture.ctx.tokenMeter
    const removable = meter.estimateMessage(east.data.message) + meter.estimateMessage(west.data.message)
    const { events, requests } = await inducePressure(fixture, agent, removable, 'Continue after the host context.')
    const adoption = events.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption)
    expect([east.seq, west.seq].some((seq) => adoption.data.shadowedSeqs.includes(seq))).toBe(true)
    expect(adoption.data.shadowedSeqs.some((seq) => firstNodes.includes(seq))).toBe(false)
    const nodes = [...agent.session.surface.nodes]
    retainedInOrder(nodes, firstNodes)
    expect(nodes).toEqual(expect.arrayContaining(injected))
    expect(fixture.model.requests).toHaveLength(requests + 1)
    const delivered = fixture.model.requests.at(-1)
    expect(delivered).toMatchObject({ outcome: 'answer', purpose: undefined })
    for (const result of [east, west]) {
      if (adoption.data.shadowedSeqs.includes(result.seq)) expect(delivered?.messages).not.toContainEqual(result.data.message)
    }
    const kinds = delivered?.messages.flatMap((message) =>
      message.source && hostKinds.includes(message.source.kind as (typeof hostKinds)[number]) ? [message.source.kind] : []
    )
    expect(new Set(kinds)).toEqual(new Set(hostKinds))
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const verified = await extractEvidence(agent.session, [checkpoint.seq])
    expect(verified?.filter(({ role }) => role === 'tool').map(({ seq }) => seq)).toEqual(
      [east.seq, west.seq].filter((seq) => adoption.data.shadowedSeqs.includes(seq))
    )
  }, modules)
})

it('supports repeated automatic compaction after a cold resume with host context still in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, firstNodes, injected, east, west, dispose } = await hostHistory(fixture, 'host-reopen')
    const meter = fixture.ctx.tokenMeter
    const first = await inducePressure(
      fixture,
      agent,
      meter.estimateMessage(east.data.message) + meter.estimateMessage(west.data.message),
      'Continue after the first host context.'
    )
    const firstCheckpoint = first.events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(firstCheckpoint)
    const id = agent.session.id
    await dispose()
    const reopened = (await fixture.resume(id, capacityPresets.managed, { maxTokens: outputTokens })).agent
    const resumedNodes = [...reopened.session.surface.nodes]
    retainedInOrder(resumedNodes, firstNodes)
    expect(resumedNodes).toEqual(expect.arrayContaining(injected))
    expect(resumedNodes).toContain(firstCheckpoint.seq)
    expect(await extractEvidence(reopened.session, [firstCheckpoint.seq])).toBeDefined()

    const south = await recordRead(fixture, reopened, 'south', 'Review the southern runner.', 55)
    const second = await inducePressure(fixture, reopened, meter.estimateMessage(south.data.message), 'Continue after reopening the host context.')
    const adoption = second.events.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption)
    expect([west.seq, south.seq].some((seq) => adoption.data.shadowedSeqs.includes(seq))).toBe(true)
    expect(adoption.data.shadowedSeqs.some((seq) => firstNodes.includes(seq))).toBe(false)
    const finalNodes = [...reopened.session.surface.nodes]
    retainedInOrder(finalNodes, firstNodes)
    expect(finalNodes).toEqual(expect.arrayContaining([...injected, firstCheckpoint.seq]))
    const secondCheckpoint = second.events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(secondCheckpoint && secondCheckpoint.seq !== firstCheckpoint.seq)
    const verified = await extractEvidence(reopened.session, [secondCheckpoint.seq])
    expect(verified?.filter(({ role }) => role === 'tool').map(({ seq }) => seq)).toEqual(
      [west.seq, south.seq].filter((seq) => adoption.data.shadowedSeqs.includes(seq))
    )
  }, modules)
})

it('skips Basic when protected host context leaves no safe cut', async () => {
  await withCapacityFixture(async (fixture) => {
    fixture.ctx.systemPrompt.context({ name: 'fixture-host-context', order: 1, text: 'Runtime fixture context.', required: true })
    const { agent } = await fixture.create('host-refusal', capacityPresets.managed, { maxTokens: outputTokens })
    injectStandardHostContext(fixture.ctx, agent)
    const source = await recordRead(fixture, agent, 'only', 'Review the only runner.', 55)
    const before = [...agent.session.surface.nodes]
    const from = agent.session.seq
    const compact = () => fixture.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    const first = await compact()
    expect(first?.result).toMatchObject({
      kind: 'error',
      text: 'Contaxis: No history can be safely compacted while keeping protected context. Continue with one independent text turn, then try again when the session is idle.',
    })
    expect((await compact())?.result).toEqual(first?.result)
    expect((await agent.session.readEvents(from)).map(({ type }) => type)).toEqual(['command/run', 'command/done', 'command/run', 'command/done'])
    expect(agent.session.surface.nodes).toEqual(before)

    const { events } = await inducePressure(fixture, agent, fixture.ctx.tokenMeter.estimateMessage(source.data.message), 'Retry the only turn.')
    expect(events.filter((event) => event.type === 'compaction/summary')).toEqual([])
    expect(agent.session.surface.nodes).toEqual(before)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
  }, modules)
})

it('rejects protected context in the matched Basic fallback and reuses the failure reason', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('host-fallback', capacityPresets.managed, { maxTokens: outputTokens })
    injectStandardHostContext(fixture.ctx, agent)
    const source = await recordRead(fixture, agent, 'protected', 'Review the protected runner.')
    await send(agent, 'Thanks.')
    const before = [...agent.session.surface.nodes]
    const from = agent.session.seq
    const compact = () => fixture.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    const first = await compact()
    expect(first?.result.kind).toBe('error')
    expect(first?.result.text).toMatch(
      /^Contaxis: The selected history includes protected host context at events #\d+(, #\d+)*\. Continue the conversation so a later closed turn can be compacted without it\.$/
    )
    expect((await compact())?.result).toEqual(first?.result)
    const events = await agent.session.readEvents(from)
    expect(events.map(({ type }) => type)).toEqual(['command/run', 'compaction/start', 'compaction/end', 'command/done', 'command/run', 'command/done'])
    const end = events.find(({ type }) => type === 'compaction/end')
    assert.ok(end?.type === 'compaction/end')
    expect(end.data.error).toContain('rejected the selected history')
    expect(agent.session.surface.nodes).toEqual(before)
    await send(agent, 'Continue with the same context.')
    expect(fixture.model.requests.at(-1)?.messages).toContainEqual(source.data.message)
  }, modules)
})

it('keeps an adjacent host node outside the Basic fallback range', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('host-tail', capacityPresets.managed, { maxTokens: outputTokens })
    const source = await recordRead(fixture, agent, 'tail', 'Review the runner before the host update.')
    const tail = agent.session.append('user/message', hostMessage('time-context'), { surfaceOp: 'append' })
    const result = await fixture.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(result?.result.kind).toBe('success')
    const summary = (await agent.session.readEvents()).find(({ type }) => type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(source.seq)
    expect(summary.data.shadowedSeqs).not.toContain(tail.seq)
    expect(agent.session.surface.nodes).toContain(tail.seq)
  }, modules)
})

it('keeps an unknown source message in place and compacts a later closed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('host-unknown', capacityPresets.managed, { maxTokens: outputTokens })
    let injected = false
    fixture.ctx.on(
      'agent/pre-step',
      async ({ agent: subject }, next) => {
        const decision = await next()
        if (subject !== agent || decision.kind !== 'enter' || injected) return decision
        injected = true
        return {
          ...decision,
          messages: [
            ...decision.messages,
            createUserMessage({
              content: [{ type: 'text', text: 'Unknown source context.' }],
              source: { kind: 'unknown-host-context' } as unknown as UserMessage['source'],
            }),
          ],
        }
      },
      { prepend: true }
    )
    await send(agent, 'First request.')
    const source = await recordRead(fixture, agent, 'unknown', 'Review the unknown runner.', 55)
    const events = await agent.session.readEvents()
    const unknown = events.find((event) => event.type === 'user/message' && (event.data.source.kind as string) === 'unknown-host-context')
    assert.ok(unknown?.type === 'user/message')
    const first = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'user')
    assert.ok(first?.type === 'user/message')
    const { events: after, requests } = await inducePressure(
      fixture,
      agent,
      fixture.ctx.tokenMeter.estimateMessage(source.data.message),
      'Continue after unknown context.'
    )
    const adoption = after.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption?.type === 'compaction/summary', 'the later closed turn stays selectable while the unknown source message is kept in place')
    expect(adoption.data.shadowedSeqs).toContain(source.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(unknown.seq)
    expect(adoption.data.summary.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')).not.toContain('Unknown source context.')
    expect(agent.session.surface.nodes).toEqual(expect.arrayContaining([first.seq, unknown.seq]))
    expect(agent.session.surface.nodes).toContain(unknown.seq)
    expect(agent.session.surface.nodes).not.toContain(source.seq)
    expect(fixture.model.requests).toHaveLength(requests + 1)
    const delivered = fixture.model.requests.at(-1)
    const kept = (await agent.session.readEvents()).find((event) => event.seq === unknown.seq)
    assert.ok(kept?.type === 'user/message')
    expect(delivered?.messages).toContainEqual(kept.data)
    expect(delivered?.messages).not.toContainEqual(source.data.message)
    expect(after.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }, modules)
})
