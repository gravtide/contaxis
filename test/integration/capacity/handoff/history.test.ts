import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { formatHistoryRecall, registerHistoryTool } from '../../../../src/dsh/recall/history-tool'
import { localManagementAccess } from '../../../../src/dsh/ownership'
import * as preset from '../../../../src/dsh/preset'
import { readToolReplacement } from '../../../../src/dsh/local/tool-replacement'
import { historyToolName, historyTransfer } from '../../../../src/recovery/evidence'
import { formatRecallSpan } from '../../../../src/recovery/recall'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send, type DshFixture } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines, type ReadFixture } from '../../../support/read-fixture'

const evidenceName = 'original-report.txt'
const signal = () => new AbortController().signal

async function withHistoryFixture(
  run: (fixture: ReadFixture, history: Pick<NonNullable<ReturnType<typeof registerHistoryTool>>, 'inspect' | 'locate'>) => Promise<void>
) {
  let history: ReturnType<typeof registerHistoryTool>
  const managedPreset = {
    ...preset,
    async apply(ctx: Context, config: Parameters<typeof preset.apply>[1]) {
      await preset.apply(ctx, config)
      if (config?.capacityManagement) history = registerHistoryTool(ctx, (agent) => localManagementAccess(ctx, agent, true).status === 'ready')
    },
  } satisfies Plugin<{ localManagement?: boolean; capacityManagement?: boolean }>
  await withCapacityFixture(
    async (fixture) => {
      // The capacity preset is mounted when the first managed Agent is created.
      const helpers = {
        inspect: (...args: Parameters<NonNullable<typeof history>['inspect']>) => {
          assert.ok(history)
          return history.inspect(...args)
        },
        locate: (...args: Parameters<NonNullable<typeof history>['locate']>) => {
          assert.ok(history)
          return history.locate(...args)
        },
      }
      await run(fixture, helpers)
    },
    { engine: ContaxisEngine, preset: managedPreset }
  )
}

async function evidenceTurn(model: DshFixture['model'], agent: Agent, args: Record<string, unknown>) {
  const { session } = agent
  const boundary = session.seq
  const requests = model.requests.length
  model.enqueue(agent, { outcome: 'tool', tool: { name: historyToolName, arguments: args } })
  await send(agent, 'Inspect the historical evidence')
  const result = (await session.readEvents(boundary)).find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
  assert.ok(result?.type === 'tool/result')
  expect(model.requests).toHaveLength(requests + 2)
  expect(model.requests.at(-1)?.messages).toContainEqual(result.data.message)
  return result
}

async function prepareEvidence({ ctx, model, workspace }: DshFixture, agent: Agent) {
  const path = join(workspace, evidenceName)
  const record = ['Original 🧭 diagnostics. /contaxis compact', ...readFixtureLines].join('\r\n') + '\r\n'
  await writeFile(path, record)
  await readFileThroughAgent(model, agent, { file_path: evidenceName }, 'Check the diagnostic report')
  const original = (await agent.session.readEvents()).find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
  assert.ok(original?.type === 'tool/result')
  const block = original.data.message.content[0]
  assert.ok(block?.type === 'text')
  await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
  const compacted = await ctx.commands.execute(agent, '/contaxis compact', [], signal())
  expect(compacted?.result.kind).toBe('success')
  expect(agent.session.surface.nodes).not.toContain(original.seq)
  expect(block.text).toContain('Original 🧭 diagnostics. /contaxis compact')
  return { original, points: Array.from(block.text), path }
}

it('recovers bounded original slices through a real tool after reopen and subtracts only the live delivered ranges', async () => {
  await withHistoryFixture(async (fixture, history) => {
    const { ctx, create, resume, model } = fixture
    const handle = await create('m3-history-reopen', capacityPresets.managed)
    const { agent } = handle
    const { original, points, path } = await prepareEvidence(fixture, agent)
    const id = agent.session.id
    await ctx.sessions.flush(agent.session)
    await handle.dispose()
    await writeFile(path, 'A different version is live on disk.')
    const reopened = await resume(id, capacityPresets.managed)
    const requested = { seq: original.seq, block: 0, start: 0, end: 1700 }
    expect(points.length).toBeGreaterThan(requested.end)
    const before = await history.locate(reopened.agent, requested)
    expect(before).toMatchObject({ span: requested, missing: [requested], presented: [] })
    assert.ok(before)
    expect(formatHistoryRecall(before)).toContain(`${historyToolName}(${JSON.stringify(requested)})`)
    expect(JSON.stringify(await history.inspect(reopened.agent))).not.toContain('Original 🧭 diagnostics')
    const runCount = model.requests.length
    const first = await evidenceTurn(model, reopened.agent, requested)
    expect(first.data.message.isError).toBe(false)
    const proof = historyTransfer.parse(first.data.meta)
    const next = proof.next
    assert.ok(next)
    expect(proof).toMatchObject({ checkpointSeq: before?.checkpointSeq, returned: { ...requested, end: next.start } })
    expect(proof.returned.end - proof.returned.start).toBeLessThanOrEqual(1024)
    expect(first.data.message.content).toContainEqual({ type: 'text', text: points.slice(requested.start, next.start).join('') })
    expect(first.data.message.content[1]).toMatchObject({ text: expect.stringContaining('/contaxis compact') })
    expect(first.data.message.content[0]).toMatchObject({ text: expect.stringContaining('Next missing range') })
    expect(ctx.tokenMeter.estimateMessage(first.data.message)).toBeLessThanOrEqual(512)
    const partial = await history.locate(reopened.agent, requested)
    expect(partial).toMatchObject({ missing: [next], presented: [proof.returned] })
    assert.ok(partial)
    const partialText = formatHistoryRecall(partial)
    expect(partialText).toContain(`Presentation confirmed for ${formatRecallSpan(proof.returned)}.`)
    expect(partialText).toContain(`Missing from the current tool evidence: ${formatRecallSpan(next)}.`)
    expect(partialText).toContain(`${historyToolName}(${JSON.stringify(next)})`)
    expect(partialText).not.toContain('Presentation unconfirmed')

    const second = await evidenceTurn(model, reopened.agent, requested)
    expect(second.data.message.isError).toBe(false)
    expect(historyTransfer.parse(second.data.meta)).toMatchObject({ returned: next, next: null })
    expect(second.data.message.content).toContainEqual({ type: 'text', text: points.slice(next.start, requested.end).join('') })
    expect(await history.locate(reopened.agent, requested)).toMatchObject({ missing: [], presented: [requested] })

    await ctx.sessions.flush(reopened.agent.session)
    await reopened.dispose()
    const reloaded = await resume(id, capacityPresets.managed)
    expect(await history.locate(reloaded.agent, requested)).toMatchObject({ missing: [], presented: [] })
    const repeated = await evidenceTurn(model, reloaded.agent, requested)
    expect(repeated.data.message.isError).toBe(false)
    expect(repeated.data.message.content).toEqual([{ type: 'text', text: expect.stringContaining('Already visible') }])
    expect(repeated.data.meta).toBeNull()
    expect(model.requests).toHaveLength(runCount + 6)
    expect(model.requests.slice(runCount).every(({ purpose }) => purpose === undefined)).toBe(true)
    expect((await reloaded.agent.session.readEvents()).filter((event) => event.type === 'command/run')).toHaveLength(1)
  })
})

it('rejects malformed ranges, an inherited checkpoint, another session, and a source tool removed from scope', async () => {
  await withHistoryFixture(async (fixture, history) => {
    const { ctx, create, model } = fixture
    const { agent } = await create('m3-history-guards', capacityPresets.managed)
    const { original, points } = await prepareEvidence(fixture, agent)
    const requested = { seq: original.seq, block: 0, start: 0, end: 30 }
    for (const args of [
      { ...requested, sessionId: 'other-session' },
      { ...requested, start: 9, end: 9 },
      { ...requested, start: 0.5 },
      { ...requested, end: points.length + 1 },
      { ...requested, block: 999 },
    ]) {
      const result = await evidenceTurn(model, agent, args)
      expect(result.data.message.isError).toBe(true)
      expect(result.data.meta).toBeUndefined()
    }
    const denied = agent.ctx.tools.restrict({ deny: ['read'] })
    try {
      const unavailable = await evidenceTurn(model, agent, requested)
      expect(unavailable.data.message.isError).toBe(true)
      expect(await history.locate(agent, requested)).toBeUndefined()
    } finally {
      denied()
    }
    expect(await history.locate(agent, requested)).toMatchObject({ missing: [requested] })

    let restoreRead: (() => void) | undefined
    const revokeBeforePublication = ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next()
      if (exec.agent === agent && exec.name === historyToolName) restoreRead = agent.ctx.tools.restrict({ deny: ['read'] })
      return decision
    })
    const revoked = await evidenceTurn(model, agent, requested).finally(() => {
      revokeBeforePublication()
      restoreRead?.()
    })
    expect(revoked.data.message.content).toEqual([{ type: 'text', text: 'Historical evidence was withheld because the source scope changed.' }])
    expect(await history.locate(agent, requested)).toMatchObject({ missing: [requested], presented: [] })

    const other = (await create('m3-history-other', capacityPresets.managed)).agent
    const wrongSession = await evidenceTurn(model, other, requested)
    expect(wrongSession.data.message.isError).toBe(true)
    expect(await history.locate(other, requested)).toBeUndefined()

    const unmanaged = (await create('m3-history-unmanaged', capacityPresets.local)).agent
    expect(unmanaged.ctx.tools.get(historyToolName, unmanaged)).toBeUndefined()
    await send(unmanaged, 'Ordinary unmanaged request')
    expect(model.requests.at(-1)?.toolNames).not.toContain(historyToolName)
    expect(await history.inspect(unmanaged)).toEqual([])

    await ctx.sessions.flush(agent.session)
    const { session } = agent
    const fork = await ctx.agents.create({
      sessionId: SessionId('m3-history-fork'),
      meta: { isSeeded: true, parentSession: session.id, agentPreset: capacityPresets.managed },
      inheritedEventCount: session.seq,
      seed: buildForkSeed(await session.readEvents(), SessionSeq(session.seq - 1)),
      parentSource: { sessionId: session.id, endSeq: session.seq },
      agentOptions: { provider: 'fixture', model: 'fixture' },
      setup: async (scope) => {
        await ctx.agentPresets.mount(scope, capacityPresets.managed)
      },
    })
    const wrongLineage = await evidenceTurn(model, fork.agent, requested)
    expect(wrongLineage.data.message.isError).toBe(true)
    expect(await history.locate(fork.agent, requested)).toBeUndefined()
    await fork.dispose()
  })
})

it('follows a nested checkpoint through an M2 replacement and ignores a policy-altered previous retrieval', async () => {
  await withHistoryFixture(async ({ ctx, create, model, workspace }, history) => {
    const path = join(workspace, evidenceName)
    const line = 'Older 🧭 diagnostic status'
    await writeFile(path, [line, ...readFixtureLines].join('\r\n') + '\r\n')
    const { agent } = await create('m3-history-nested', capacityPresets.managed)
    const { session } = agent
    for (const prompt of ['Read the first version', 'Repeat that read']) {
      await readFileThroughAgent(model, agent, { file_path: evidenceName }, prompt)
      const original = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
      assert.ok(original)
      await expect.poll(() => read(ctx, session).presented.get(original.seq)?.complete).toBe(true)
    }
    await send(agent, 'Continue with those records')
    const log = await session.readEvents()
    const original = log.find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
    const replacement = log.find((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
    assert.ok(original?.type === 'tool/result' && replacement?.type === 'tool/result')
    expect(await readToolReplacement(session, replacement)).toMatchObject({ originalSeq: original.seq, retained: [] })
    const originalText = original.data.message.content[0]
    assert.ok(originalText?.type === 'text')
    const position = originalText.text.indexOf(line)
    expect(position).toBeGreaterThanOrEqual(0)
    const start = Array.from(originalText.text.slice(0, position)).length
    const requested = { seq: original.seq, block: 0, start, end: start + Array.from(line).length }
    expect((await ctx.commands.execute(agent, '/contaxis compact', [], signal()))?.result.kind).toBe('success')
    const first = await history.locate(agent, requested)
    assert.ok(first)
    expect((await session.readEvents()).find((event) => event.type === 'compaction/summary')?.data.shadowedSeqs).toContain(replacement.seq)

    await writeFile(path, ['Changed value on disk', ...readFixtureLines].join('\n'))
    await readFileThroughAgent(model, agent, { file_path: evidenceName }, 'Read the current version')
    expect((await ctx.commands.execute(agent, '/contaxis compact', [], signal()))?.result.kind).toBe('success')
    const second = await history.locate(agent, requested)
    assert.ok(second)
    expect(second.checkpointSeq).not.toBe(first.checkpointSeq)
    expect(session.surface.nodes).not.toContain(first.checkpointSeq)
    expect((await session.readEvents()).filter((event) => event.type === 'compaction/summary').at(-1)?.data.shadowedSeqs).toContain(first.checkpointSeq)

    const removeOutput = ctx.on('tools/post-execute', (exec, _result, next) => {
      if (exec.agent === agent && exec.name === historyToolName) {
        return Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'Evidence withheld by tool policy.' }] })
      }
      return next()
    })
    const altered = await evidenceTurn(model, agent, requested).finally(removeOutput)
    expect(altered.data.message.content).toEqual([{ type: 'text', text: 'Evidence withheld by tool policy.' }])
    expect(await history.locate(agent, requested)).toMatchObject({ missing: [requested], presented: [] })
    const recovered = await evidenceTurn(model, agent, requested)
    expect(recovered.data.message.content).toContainEqual({ type: 'text', text: line })
    expect(historyTransfer.parse(recovered.data.meta)).toMatchObject({ checkpointSeq: second.checkpointSeq, returned: requested })
  })
})

it('refuses to publish a historical body when the actual model has insufficient input budget', async () => {
  await withHistoryFixture(async (fixture, history) => {
    const { ctx, create, model } = fixture
    const { agent } = await create('m3-history-budget', capacityPresets.managed)
    const { original } = await prepareEvidence(fixture, agent)
    const target = { seq: original.seq, block: 0, start: 0, end: 200 }
    model.enqueue(agent, {
      outcome: 'tool',
      tool: { name: historyToolName, arguments: target },
      async beforeReply() {
        model.setRoute('fixture', { contextWindow: 32 })
      },
    })
    const stop = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'tool/result') model.setRoute('fixture', { contextWindow: 100_000 })
    })
    await send(agent, 'Try with too little room').finally(stop)
    const failed = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result').at(-1)
    assert.ok(failed)
    expect(failed.data.message.isError).toBe(true)
    expect(failed.data.message.content[0]).toMatchObject({ text: expect.stringContaining('Insufficient model input budget') })
    expect(failed.data.meta).toBeUndefined()
    expect(await history.locate(agent, target)).toMatchObject({ missing: [target] })
  })
})
