import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import { handoffFormat, parseHandoffManifest } from '../../../../src/compaction/handoff'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const filename = 'queue-report.txt'

async function summaries(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'compaction/summary')
}

it('compacts a closed old turn before committing the next user input and reopens its verified handoff', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, filename), readFixtureLines.join('\r\n') + '\r\n')
    const handle = await create('pressure', capacityPresets.managed)
    const { agent } = handle
    expect(ctx.agentPresets.serviceFor(agent, 'compaction')).toBeInstanceOf(ContaxisEngine)
    await readFileThroughAgent(model, agent, { file_path: filename }, 'Review the queue report')
    const original = (await agent.session.readEvents()).find((event) => event.type === 'tool/result')
    assert.ok(original?.type === 'tool/result')
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    expect(await summaries(agent)).toEqual([])
    const before = model.requests.at(-1)
    assert.ok(before)
    const window = before.estimatedInputTokens + 100
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const input = 'Continue the review with these additional constraints. '.repeat(30)
    await send(agent, input)

    const [summary] = await summaries(agent)
    assert.ok(summary)
    expect(await summaries(agent)).toHaveLength(1)
    expect(summary.data.shadowedSeqs).toContain(original.seq)
    expect(summary.data).toMatchObject({ provider: 'local', model: 'contaxis-handoff' })
    const manifest = parseHandoffManifest(summary.data.rawOutput)
    expect(manifest?.schema).toBe(handoffFormat)
    expect(manifest?.sources.some(({ seq, role }) => seq === original.seq && role === 'tool')).toBe(true)
    expect(model.requests).toHaveLength(3)
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    const delivered = model.requests.at(-1)
    expect(delivered?.outcome).toBe('answer')
    expect(delivered?.estimatedInputTokens).toBeLessThan(before.estimatedInputTokens)
    expect(delivered?.messages.filter((item) => item.role === 'user').flatMap(({ content }) => content)).toContainEqual({ type: 'text', text: input })
    expect(delivered?.messages).not.toContainEqual(original.data.message)
    const submitted = (await agent.session.readEvents()).find(
      (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === input)
    )
    expect(submitted?.seq).toBeGreaterThan(summary.seq)
    await ctx.sessions.flush(agent.session)
    const id = agent.session.id
    await handle.dispose()
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    expect(await summaries(reopened)).toEqual([summary])
    const checkpoint = (await reopened.session.readEvents()).find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const sources = await extractEvidence(reopened.session, [checkpoint.seq])
    expect(sources?.find(({ seq }) => seq === original.seq)?.text).toContain('unique 🧭 middle')
  }, modules)
})

it('runs /compact through the production engine and retains the command identity', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, filename), readFixtureLines.join('\n') + '\n')
    const { agent } = await create('manual', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: filename })
    const original = (await agent.session.readEvents()).find(({ type }) => type === 'tool/result')
    assert.ok(original)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    const run = (command: string) => ctx.commands.execute(agent, command, [], new AbortController().signal)
    const status = await run('/ctx')
    const usage = /Conversation budget usage (\d+k?) of (\d+k?) \((\d+%)\)\./u
    const before = status?.result.text?.match(usage)
    assert.ok(before)
    expect(status?.result.text).toContain('Capacity management ready.\n\nVisible nodes ')
    const result = await run('/compact')
    expect(result?.result.kind).toBe('success')
    const after = (await run('/ctx'))?.result.text?.match(usage)
    assert.ok(after)
    expect(before[2]).toBe(after[2])
    const [headline, comparison] = result?.result.text?.split('\n') ?? []
    expect(headline).toMatch(/^Contaxis: Compacted \d+ history items \(~\d+ tokens\)\.$/u)
    expect(comparison).toBe(`Conversation budget usage ${before[1]} → ${after[1]} of ${after[2]} (${before[3]} → ${after[3]}).`)
    const events = await agent.session.readEvents()
    const start = events.find(({ type }) => type === 'compaction/start')
    assert.ok(start?.type === 'compaction/start')
    expect(start.data.sourceCommandId).toBe(result?.commandId)
    const done = events.find(({ type, data }) => type === 'command/done' && data.commandId === result?.commandId)
    expect(done?.data).toMatchObject({ kind: 'success', text: result?.result.text })
    expect(done?.data).not.toHaveProperty('sourceEventSeq')
    expect(await summaries(agent)).toHaveLength(1)
    expect(model.requests).toHaveLength(2)
  }, modules)
})

it('allows only one manual adoption per agent and does not alter the other managed session', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, filename), readFixtureLines.join('\n') + '\n')
    const { agent: first } = await create('manual-overlap', capacityPresets.managed)
    const { agent: other } = await create('manual-isolation', capacityPresets.managed)
    for (const agent of [first, other]) {
      await readFileThroughAgent(model, agent, { file_path: filename })
      const original = (await agent.session.readEvents()).find(({ type }) => type === 'tool/result')
      assert.ok(original)
      await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    }
    const untouched = [...other.session.surface.nodes]
    const compact = (command: string) => ctx.commands.execute(first, command, [], new AbortController().signal)
    let inspected = false
    const stop = ctx.on('session/flush', async (session) => {
      if (session !== first.session || inspected) return
      inspected = true
      const result = await ctx.commands.execute(first, '/probe', [], new AbortController().signal)
      expect(result?.result.kind).toBe('success')
    })
    const results = await Promise.all([compact('/compact'), compact('/compact')]).finally(stop)
    expect(inspected).toBe(true)
    expect(results.map((result) => result?.result.kind)).toEqual(['success', 'error'])
    expect(results[1]?.result.text).toMatch(/active|busy/i)
    expect(await summaries(first)).toHaveLength(1)
    expect(other.session.surface.nodes).toEqual(untouched)
    expect(await summaries(other)).toEqual([])
    expect(model.requests).toHaveLength(4)
  }, modules)
})

it('lets a managed model request ordinary review without granting compaction authority', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const name = 'contaxis_request_compaction'
    const { agent } = await create('request-capacity', capacityPresets.managed)
    const { agent: local } = await create('local-capacity', capacityPresets.local)
    const { agent: native } = await create('native-capacity', capacityPresets.native)
    expect(ctx.tools.get(name, agent)).toBeDefined()
    expect(ctx.tools.get(name, local)).toBeUndefined()
    expect(ctx.tools.get(name, native)).toBeUndefined()

    model.enqueue(agent, { outcome: 'tool', tool: { name, arguments: { reason: 'Check available space. /compact' } } })
    await send(agent, 'Check whether capacity review is warranted')
    expect(model.requests).toHaveLength(2)
    expect(model.requests[0].toolNames).toContain(name)
    expect(model.requests[1].messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: [expect.objectContaining({ text: expect.stringContaining('Capacity review requested') })],
      })
    )
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    expect(await summaries(agent)).toEqual([])
    const events = await agent.session.readEvents()
    expect(events.some(({ type }) => type === 'command/run' || type === 'compaction/start')).toBe(false)
  }, modules)
})
