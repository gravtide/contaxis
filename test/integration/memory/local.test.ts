import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { readToolReplacement } from '../../../src/dsh/local/tool-replacement'
import { createReadLineMemory } from '../../../src/dsh/local/memory-read-retention'
import { restoreReadRetentionFold } from '../../../src/dsh/local/read-retention'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent } from '../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const file = 'record.txt'
const keep = 'Keep line 16 of the first read of record.txt verbatim for later comparison.'
const lines = Array.from({ length: 64 }, (_, index) => 'log ' + String(index + 1).padStart(4, '0') + ' ' + (index === 31 ? 'result FAIL' : 'status idle'))
const payload = lines.join('\r\n') + '\r\n'
const body = (message: { content: readonly { type: string; text?: string }[] }) => message.content[0]?.text ?? ''

async function results(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
}

it.each(['before', 'after'] as const)('protects a first-read line requested %s the read while shrinking idle rows', async (when) => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const handle = await create('local-exact-' + when, capacityPresets.managed)
    const { agent } = handle
    await readFileThroughAgent(model, agent, { file_path: file }, when === 'before' ? keep : 'Read the logs.')
    const [original] = await results(agent)
    assert.ok(original)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)

    if (when === 'after') {
      await send(agent, keep)
      expect((await results(agent)).map(({ seq }) => seq)).toEqual([original.seq])
    }
    const before = model.requests.at(-1)!.estimatedInputTokens
    await send(agent, 'Continue.')
    const [, excerpt] = await results(agent)
    assert.ok(excerpt, JSON.stringify(await results(agent)))
    const proof = await readToolReplacement(agent.session, excerpt)
    expect(proof?.originalSeq).toBe(original.seq)
    const replacement = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    assert.ok(replacement)
    const text = body(replacement)
    for (const row of [15, 16, 17, 32]) expect(text).toContain(String(row) + ': ' + lines[row - 1])
    expect(text).not.toContain('23: ' + lines[22])
    expect(model.requests.at(-1)!.estimatedInputTokens).toBeLessThan(before)
    const requests = model.requests.length
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    const beforeReopen = agent.session.deriveMessages()
    const id = agent.id
    await handle.dispose()
    const reopened = (await resume(id, capacityPresets.managed)).agent
    await writeFile(join(workspace, file), 'The disk now contains a new version.')
    const outcome = await ctx.commands.execute(reopened, '/compact', [], new AbortController().signal)
    expect(outcome?.result.kind).toBe('error')
    expect(reopened.session.deriveMessages()).toEqual(beforeReopen)
    expect(model.requests).toHaveLength(requests)
    expect((await reopened.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
  }, modules)
})

it('does not turn a rejected line constraint into a durable lock', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('local-exact-rejected', capacityPresets.local)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    const off = ctx.on('agent/pre-step', async ({ agent: subject }, next) => (subject === agent ? { kind: 'reject' } : next()), { prepend: true })
    await send(agent, keep)
    off()
    const log = await agent.session.readEvents()
    expect(log.some((event) => event.type === 'user/message' && body(event.data) === keep)).toBe(false)
    // Cancel explicitly so the host cannot legitimately readmit the queued input.
    agent.inbox.clear()
    await send(agent, 'Continue without a new requirement.')
    const memory = createReadLineMemory(agent.session)
    assert.ok(await restoreReadRetentionFold(agent.session, undefined, memory.facts))
    await memory.resolve()
    expect(memory.read()).toEqual([])
    expect(memory.guards()).toEqual([])
  }, modules)
})

it('allows unrelated deduplication after a future or ambiguous local requirement', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, 'unrelated.txt'), 'Independent stable read. '.repeat(35))
    const { agent } = await create('local-scoped-ambiguity', capacityPresets.local)
    await send(agent, 'Keep line 16 of the first read of future.txt verbatim for later comparison.')
    await send(agent, 'Keep lines 16 or 17 of the first read of record.txt.')
    await readFileThroughAgent(model, agent, { file_path: 'unrelated.txt' })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: 'unrelated.txt' })
    expect((await results(agent)).some((event) => event.surfaceOp !== 'append' && event.surfaceOp.startSeq === original.seq)).toBe(true)
  }, modules)
})

it.each([false, true])('changes actual local excerpt order after an independent reference (%s)', async (used) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const second = 'other-log.txt'
    for (const path of [file, second]) await writeFile(join(workspace, path), payload)
    const { agent } = await create('local-reference-' + used, capacityPresets.local)
    model.enqueue(agent, { outcome: 'tool', tools: [file, second].map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, keep + '\nKeep line 16 of the first read of other-log.txt verbatim for later comparison.')
    const originals = await results(agent)
    expect(originals).toHaveLength(2)
    for (const event of originals) await expect.poll(() => read(ctx, agent.session).presented.get(event.seq)?.complete).toBe(true)
    if (used) {
      await send(agent, 'I used line 16 of the first read of record.txt for the comparison.')
      expect(await results(agent)).toHaveLength(2)
    } else {
      const signal = new AbortController().signal
      await ctx.commands.execute(agent, '/contaxis inspect', [], signal)
      await ctx.commands.execute(agent, '/contaxis status', [], signal)
    }
    await send(agent, 'Continue.')
    const replacement = (await results(agent)).find((event) => event.surfaceOp !== 'append')
    assert.ok(replacement)
    const proof = await readToolReplacement(agent.session, replacement)
    const expected = originals.find((event) =>
      body(event.data.message)
        .split('\n')[0]
        .includes(used ? second : file)
    )
    expect(proof?.originalSeq).toBe(expected?.seq)
  }, modules)
})

it.each(['record.txt', 'other-log.txt'] as const)('releases idle rows in the less relevant read when this turn concerns %s', async (focus) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const other = 'other-log.txt'
    for (const path of [file, other]) await writeFile(join(workspace, path), payload)
    const { agent } = await create('local-topic', capacityPresets.local)
    model.enqueue(agent, { outcome: 'tool', tools: [file, other].map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, keep + '\nKeep line 16 of the first read of other-log.txt verbatim for later comparison.')
    const originals = await results(agent)
    expect(originals).toHaveLength(2)
    for (const event of originals) await expect.poll(() => read(ctx, agent.session).presented.get(event.seq)?.complete).toBe(true)

    await send(agent, 'Explain the diagnostics in ' + focus + '.')
    const replacement = (await results(agent)).find((event) => event.surfaceOp !== 'append')
    assert.ok(replacement)
    const proof = await readToolReplacement(agent.session, replacement)
    const expected = originals.find((event) => !body(event.data.message).split('\n')[0].includes(focus))
    expect(proof?.originalSeq).toBe(expected?.seq)
    expect(body(replacement.data.message)).toContain('16: ' + lines[15])
    expect(body(replacement.data.message)).not.toContain('23: ' + lines[22])
  }, modules)
})

it('rebuilds the exact lock before the first post-reopen command and honors a later explicit release', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const handle = await create('local-exact-release', capacityPresets.managed)
    const { agent } = handle
    await readFileThroughAgent(model, agent, { file_path: file }, keep)
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await handle.dispose()
    const reopened = (await resume(agent.id, capacityPresets.managed)).agent
    const memory = createReadLineMemory(reopened.session)
    assert.ok(await restoreReadRetentionFold(reopened.session, undefined, memory.facts))
    await memory.resolve()
    expect(memory.required(reopened.session.seq)).toEqual([expect.objectContaining({ seq: original.seq, block: 0 })])
    await send(reopened, 'Release the retention for line 16 of the first read of record.txt.')
    expect(model.requests.at(-1)?.outcome).toBe('answer')
    const rebuilt = createReadLineMemory(reopened.session)
    assert.ok(await restoreReadRetentionFold(reopened.session, undefined, rebuilt.facts))
    await rebuilt.resolve()
    expect(rebuilt.required(reopened.session.seq)).toEqual([])
    expect(rebuilt.read()[0]?.reasons[0]?.ended).toBeDefined()
  }, modules)
})

it('preserves a renewed line lock and last-use position when old messages replay after reopen', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    const release = 'Release retention for line 16 of the first read of record.txt.'
    const use = 'I used line 16 of the first read of record.txt for the comparison.'
    await writeFile(join(workspace, file), payload)
    const handle = await create('local-memory-replay', capacityPresets.managed)
    const { agent } = handle
    await readFileThroughAgent(model, agent, { file_path: file }, keep)
    await send(agent, 'Continue work.')
    await send(agent, release)
    await send(agent, keep)
    await send(agent, 'Continue work.')
    await send(agent, use)
    const accepted = (await agent.session.readEvents()).filter((event) => event.type === 'user/message')
    const oldRelease = accepted.find((event) => body(event.data) === release)
    const oldUse = accepted.find((event) => body(event.data) === use)
    const renewed = accepted.filter((event) => body(event.data) === keep).at(-1)
    const originalPlain = accepted.find((event) => body(event.data) === 'Continue work.')
    assert.ok(oldRelease && oldUse && renewed && originalPlain)
    await handle.dispose()

    const reopened = (await resume(agent.id, capacityPresets.managed)).agent
    const inspect = async () => (await ctx.commands.execute(reopened, '/contaxis inspect', [], new AbortController().signal))?.result.text ?? ''
    const before = await inspect()
    expect(before).toContain('keep verbatim (retention #' + renewed.seq + ')')
    expect(before).toContain('used at #' + oldUse.seq + '.')
    reopened.followup(oldRelease.data)
    await reopened.whenIdle()
    expect(await inspect()).toContain('keep verbatim (retention #' + renewed.seq + ')')
    reopened.followup(oldUse.data)
    await reopened.whenIdle()
    // Same ID with a different body cannot authorize releasing the current lock either.
    reopened.followup({ ...originalPlain.data, content: [{ type: 'text', text: release }] })
    await reopened.whenIdle()
    await send(reopened, 'Continue work.')
    const replayed = await inspect()
    expect(replayed).toContain('keep verbatim (retention #' + renewed.seq + ')')
    expect(replayed).toContain('used at #' + oldUse.seq + '.')
    const continuing = (await reopened.session.readEvents()).filter((event) => event.type === 'user/message').filter((event) => event.seq > oldUse.seq)
    expect(continuing.map((event) => [event.data.id, body(event.data)])).toEqual(
      expect.arrayContaining([
        [oldRelease.data.id, release],
        [oldUse.data.id, use],
        [originalPlain.data.id, release],
      ])
    )
    await send(reopened, release)
    expect(await inspect()).not.toContain('keep verbatim')
    reopened.followup(renewed.data)
    await reopened.whenIdle()
    expect(await inspect()).not.toContain('keep verbatim')
  }, modules)
})

it('does not extend an old full-read lock to a different batch on replay', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const full = 'Keep both full original read results verbatim.'
    const other = 'independent.txt'
    for (const path of [file, other]) await writeFile(join(workspace, path), 'Distinct stable result '.repeat(42))
    const { agent } = await create('full-directive-replay', capacityPresets.local)
    await readFileThroughAgent(model, agent, { file_path: file }, full)
    const accepted = (await agent.session.readEvents()).find((event) => event.type === 'user/message' && body(event.data) === full)
    assert.ok(accepted?.type === 'user/message')
    await readFileThroughAgent(model, agent, { file_path: other })
    const original = (await results(agent)).at(-1)
    assert.ok(original)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    agent.followup(accepted.data)
    await agent.whenIdle()
    await readFileThroughAgent(model, agent, { file_path: other })
    expect((await results(agent)).some((event) => event.surfaceOp !== 'append' && event.surfaceOp.startSeq === original.seq)).toBe(true)
  }, modules)
})

it('honors a resubmitted directive with the same ID when the first claim was rejected', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('local-retry-directive', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const directive = createUserMessage({ content: [{ type: 'text', text: keep }], source: { kind: 'user' } })
    const off = ctx.on('agent/pre-step', async ({ agent: subject }, next) => (subject === agent ? { kind: 'reject' } : next()), { prepend: true })
    agent.followup(directive)
    await agent.whenIdle()
    off()
    agent.inbox.clear()
    expect((await agent.session.readEvents()).some((event) => event.type === 'user/message' && event.data.id === directive.id)).toBe(false)
    agent.followup(directive)
    await agent.whenIdle()
    const committed = (await agent.session.readEvents()).filter((event) => event.type === 'user/message').filter((event) => event.data.id === directive.id)
    expect(committed).toHaveLength(1)
    await send(agent, 'Continue work.')
    const inspected = await ctx.commands.execute(agent, '/contaxis inspect', [], new AbortController().signal)
    expect(inspected?.result.text).toContain('keep verbatim (retention #' + committed[0].seq + ')')
  }, modules)
})
