import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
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

/** Append one unknown source kind message to the next entering step of this agent. */
function injectUnknownContext(ctx: ReadFixture['ctx'], agent: Agent) {
  let pending = false
  const dispose = ctx.on(
    'agent/pre-step',
    async ({ agent: subject }, next) => {
      const decision = await next()
      if (subject !== agent || decision.kind !== 'enter' || !pending) return decision
      pending = false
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
  return { inject: () => (pending = true), dispose }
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

async function sendImage(agent: Agent, prompt: string) {
  const attachmentId = 'fixture-image' as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']
  agent.followup(
    createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: prompt },
        { type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
      ],
    })
  )
  await agent.whenIdle()
  const events = await agent.session.readEvents()
  const image = events.filter((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'image')).at(-1)
  assert.ok(image?.type === 'user/message')
  return image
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
  const injected = events
    .filter((event) => event.type === 'user/message' && hostKinds.includes(event.data.source.kind as (typeof hostKinds)[number]))
    .map((event) => event.seq)
  expect(injected).toHaveLength(hostKinds.length)
  return { ...handle, firstNodes, injected }
}

function retainedInOrder(nodes: readonly number[], expected: readonly number[]) {
  const positions = expected.map((seq) => nodes.indexOf(seq as never))
  expect(positions.every((index) => index >= 0)).toBe(true)
  expect([...positions].sort((left, right) => left - right)).toEqual(positions)
}

function compactCommand(fixture: ReadFixture, agent: Agent) {
  return fixture.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
}

it('keeps an image-bearing message in place and compacts a later closed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('opaque-manual', capacityPresets.managed, { maxTokens: outputTokens })
    await send(agent, 'First request.')
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const before = [...agent.session.surface.nodes]
    const imageBlocks = structuredClone(image.data.content)
    const result = await compactCommand(fixture, agent)
    expect(result?.result).toMatchObject({ kind: 'success' })
    const events = await agent.session.readEvents()
    const summary = events.filter((event) => event.type === 'compaction/summary').at(-1)
    assert.ok(summary)
    expect(summary.data.shadowedSeqs).toContain(east.seq)
    expect(summary.data.shadowedSeqs).not.toContain(image.seq)
    const nodes = [...agent.session.surface.nodes]
    expect(nodes).not.toEqual(before)
    expect(nodes).toContain(image.seq)
    const retained = await agent.session.readEvents()
    const kept = retained.find((event) => event.seq === image.seq)
    assert.ok(kept?.type === 'user/message')
    expect(kept.surfaceOp).toBe('append')
    expect(kept.data.content).toEqual(imageBlocks)
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const verified = await extractEvidence(agent.session, [checkpoint.seq], new AbortController().signal)
    expect(verified?.some(({ role, seq }) => role === 'tool' && seq === east.seq)).toBe(true)
  }, modules)
})

it('keeps host context and an image-bearing message in place and compacts a later closed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, firstNodes, injected } = await hostHistory(fixture, 'opaque-host')
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const result = await compactCommand(fixture, agent)
    expect(result?.result).toMatchObject({ kind: 'success' })
    const summary = (await agent.session.readEvents()).find((event) => event.type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(east.seq)
    expect(summary.data.shadowedSeqs).not.toContain(image.seq)
    expect(summary.data.shadowedSeqs.some((seq) => firstNodes.includes(seq))).toBe(false)
    const nodes = [...agent.session.surface.nodes]
    retainedInOrder(nodes, firstNodes)
    expect(nodes).toContain(image.seq)
    expect(nodes).toEqual(expect.arrayContaining(injected))
  }, modules)
})

it('refuses with the confirmed blocker when only an image-bearing turn can be reduced', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('opaque-only', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const before = [...agent.session.surface.nodes]
    const from = agent.session.seq
    const first = await compactCommand(fixture, agent)
    expect(first?.result.kind).toBe('error')
    expect(first?.result.text).toMatch(new RegExp('^Contaxis: The selected history includes content Contaxis keeps in place at events #' + image.seq + '\\b'))
    expect(first?.result.text).toContain('Continue the conversation so a later closed turn can be compacted without it.')
    expect((await compactCommand(fixture, agent))?.result).toEqual(first?.result)
    const events = await agent.session.readEvents(from)
    expect(events.map(({ type }) => type)).toEqual(['command/run', 'compaction/start', 'compaction/end', 'command/done', 'command/run', 'command/done'])
    const end = events.find(({ type }) => type === 'compaction/end')
    assert.ok(end?.type === 'compaction/end')
    expect(end.data.error).toContain('keeps in place at events #' + image.seq)
    expect(agent.session.surface.nodes).toEqual(before)
    expect(agent.session.surface.nodes).toContain(image.seq)
  }, modules)
})

it('keeps an unknown source kind in place and compacts a disjoint closed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('opaque-unknown', capacityPresets.managed, { maxTokens: outputTokens })
    await send(agent, 'First request.')
    const unknown = injectUnknownContext(fixture.ctx, agent)
    unknown.inject()
    await recordRead(fixture, agent, 'north', 'Review the northern runner.', 55)
    unknown.dispose()
    const events = await agent.session.readEvents()
    const injected = events.find((event) => event.type === 'user/message' && (event.data.source.kind as string) === 'unknown-host-context')
    assert.ok(injected?.type === 'user/message' && injected.surfaceOp === 'append')
    const south = await recordRead(fixture, agent, 'south', 'Review the southern runner.', 55)
    const result = await compactCommand(fixture, agent)
    expect(result?.result).toMatchObject({ kind: 'success' })
    const summary = (await agent.session.readEvents()).find((event) => event.type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(south.seq)
    expect(summary.data.shadowedSeqs).not.toContain(injected.seq)
    expect(agent.session.surface.nodes).toContain(injected.seq)
  }, modules)
})

it('keeps an earlier instruction that an image-bearing message corrects outside the cut', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('opaque-revision', capacityPresets.managed, { maxTokens: outputTokens })
    const instruction =
      'Summarize every release note in two short lines, name the affected component first, keep the wording plain, and list the verification command at the end of the summary without extra commentary.'
    const north = await recordRead(fixture, agent, 'north', instruction, 55)
    const events = await agent.session.readEvents()
    const earlier = events.find(
      (event) =>
        event.type === 'user/message' &&
        event.data.source.kind === 'user' &&
        event.data.content.some((block) => block.type === 'text' && block.text === instruction)
    )
    assert.ok(earlier?.type === 'user/message')
    const image = await sendImage(
      agent,
      `Correction: replace my earlier instruction "${instruction}" with "${instruction.replace('two short lines', 'three short lines')}"`
    )
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const result = await compactCommand(fixture, agent)
    expect(result?.result).toMatchObject({ kind: 'success' })
    const summary = (await agent.session.readEvents()).find((event) => event.type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(east.seq)
    expect(summary.data.shadowedSeqs).not.toContain(earlier.seq)
    expect(summary.data.shadowedSeqs).not.toContain(north.seq)
    const nodes = [...agent.session.surface.nodes]
    expect(nodes).toContain(earlier.seq)
    expect(nodes).toContain(image.seq)
  }, modules)
})

it('does not rewrite when an in-place message cites sources that evidence cannot verify', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('opaque-unverified', capacityPresets.managed, { maxTokens: outputTokens })
    await send(agent, 'First request.')
    const events = await agent.session.readEvents()
    const origin = events.find((event) => event.type === 'user/message')
    assert.ok(origin?.type === 'user/message')
    const cited = agent.session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Cited note that no source list can verify.' }] }),
      { surfaceOp: 'append', sourceEventSeqs: [origin.seq] }
    )
    await recordRead(fixture, agent, 'west', 'Review the western runner.', 55)
    const before = [...agent.session.surface.nodes]
    const first = await compactCommand(fixture, agent)
    expect(first?.result.kind).toBe('error')
    expect(first?.result.text).toContain('keeps in place at events #' + cited.seq)
    expect((await compactCommand(fixture, agent))?.result).toEqual(first?.result)
    expect(agent.session.surface.nodes).toEqual(before)
    expect((await agent.session.readEvents()).filter((event) => event.type === 'compaction/summary')).toEqual([])
  }, modules)
})

it('re-evaluates a refused view after new history arrives and keeps content text out of the refusal', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('opaque-revise', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'Private attachment wording should stay out of diagnostics.')
    const first = await compactCommand(fixture, agent)
    expect(first?.result.kind).toBe('error')
    expect(first?.result.text).not.toContain('Private attachment wording')
    const late = await recordRead(fixture, agent, 'late', 'Review the late runner.', 55)
    const second = await compactCommand(fixture, agent)
    expect(second?.result).toMatchObject({ kind: 'success' })
    const summary = (await agent.session.readEvents()).find((event) => event.type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(late.seq)
    expect(summary.data.shadowedSeqs).not.toContain(image.seq)
    expect(agent.session.surface.nodes).toContain(image.seq)
  }, modules)
})
