import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { expect, it, vi } from 'vitest'
import ContaxisEngine, { readCompactionAdoption, type EnginePolicy } from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { send } from '../../../support/dsh-fixture'
import { read } from '../../../support/contaxis-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

const composition = { engine: ContaxisEngine, preset, bindPresetPolicy: false }

const command = (ctx: Context, agent: Agent, signal = new AbortController().signal) => ctx.commands.execute(agent, '/compact', [], signal)
const history = 'Historical project context and verified work. '.repeat(400)
const local = () => ({
  summary: [{ type: 'text' as const, text: 'Local handoff: continue with the remaining confirmed work.' }],
  rawOutput: [{ type: 'text' as const, text: '{"version":1,"work":"remaining confirmed work"}' }],
})

it('declines a manual selection whose omitted empty endpoint prevents a unique match', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('empty-capacity', capacityPresets.managed)
    await send(agent, history)
    model.enqueue(agent, { outcome: 'empty-max-tokens' })
    await send(agent, 'This step leaves an empty assistant node.')
    const engine = getEngine(ctx, agent)
    const compile = vi.fn(local)
    const onFailure = vi.fn()
    engine.bindPolicy(agent, { canCommit: () => true, compile, onFailure })
    const before = [...agent.session.surface.nodes]
    const result = await command(ctx, agent)
    expect(result?.result.kind).toBe('error')
    expect(agent.session.surface.nodes).toEqual(before)
    expect(compile).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'not-adopted' }))
    expect(model.requests).toHaveLength(2)
  }, composition)
})

function getEngine(ctx: Context, agent: Agent): ContaxisEngine {
  const engine = ctx.agentPresets.serviceFor(agent, 'compaction')
  if (!(engine instanceof ContaxisEngine)) throw new Error('Managed test engine unavailable')
  return engine
}

async function log(agent: Agent) {
  return (await agent.session.readEvents()).filter(
    (row) =>
      row.type === 'compaction/start' ||
      row.type === 'compaction/summary' ||
      row.type === 'compaction/end' ||
      (row.type === 'user/message' && row.data.source.kind === 'compact-checkpoint')
  )
}

function gate(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('refuses a competing root engine and rechecks permission after local compilation awaits', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('competing-capacity', capacityPresets.managed)
    await send(agent, history)
    const engine = getEngine(ctx, agent)
    const compile = vi.fn(local)
    const unbind = engine.bindPolicy(agent, { canCommit: () => true, compile })
    const competitor = await ctx.plugin(BasicCompactionEngine, { auto: true })
    expect((await command(ctx, agent))?.result.kind).toBe('error')
    expect(await log(agent)).toEqual([])
    expect(compile).not.toHaveBeenCalled()
    await competitor.dispose()
    unbind()

    let allowed = true
    engine.bindPolicy(agent, {
      canCommit: () => allowed,
      async compile() {
        await Promise.resolve()
        allowed = false
        return local()
      },
    })
    expect((await command(ctx, agent))?.result.kind).toBe('error')
    expect((await log(agent)).map(({ type }) => type)).toEqual(['compaction/start', 'compaction/end'])
    expect(model.requests).toHaveLength(1)
  }, composition)
})

it('serializes official requests, drains cancellation, and suppresses retries on one failed basis', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('cancel-capacity', capacityPresets.managed)
    await send(agent, history)
    const engine = getEngine(ctx, agent)
    const entered = gate()
    const release = gate()
    const compile = vi.fn<EnginePolicy['compile']>(async () => {
      entered.resolve()
      await release.promise
      return local()
    })
    const recovery = vi.fn(() => true)
    ctx.on('compaction/summary-error', recovery)
    const onFailure = vi.fn()
    const unbind = engine.bindPolicy(agent, { canCommit: () => true, compile, onFailure })
    const controller = new AbortController()
    const active = command(ctx, agent, controller.signal)
    try {
      await Promise.race([
        entered.promise,
        active.then(() => {
          throw new Error('Compaction did not reach the compiler')
        }),
      ])
      expect((await command(ctx, agent))?.result.text).toContain('active compaction')
    } finally {
      controller.abort(new Error('Fixture cancelled'))
      release.resolve()
    }
    await expect(active).rejects.toBe(controller.signal.reason)
    await expect.poll(() => onFailure.mock.calls.length).toBe(1)
    expect((await log(agent)).map(({ type }) => type)).toEqual(['compaction/start', 'compaction/end'])
    expect(recovery).not.toHaveBeenCalled()
    unbind()

    const decline = vi.fn(() => undefined)
    engine.bindPolicy(agent, { canCommit: () => true, compile: decline })
    expect((await command(ctx, agent))?.result.text).toContain('could not produce a useful summary')
    expect((await command(ctx, agent))?.result.kind).toBe('error')
    expect(decline).toHaveBeenCalledTimes(1)
    expect(recovery).not.toHaveBeenCalled()
    expect((await log(agent)).map(({ type }) => type)).toEqual(['compaction/start', 'compaction/end', 'compaction/start', 'compaction/end'])
    expect(model.requests).toHaveLength(1)
  }, composition)
})

it('reports an adopted checkpoint after a flush rejection and verifies it without applying again', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('flush-capacity', capacityPresets.managed)
    await send(agent, history)
    const engine = getEngine(ctx, agent)
    const onAdopt = vi.fn()
    const onFailure = vi.fn()
    const compile = vi.fn(local)
    engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt, onFailure })
    const stop = ctx.on('session/flush', () => {
      throw new Error('Fixture flush failure')
    })
    const initial = await command(ctx, agent).finally(stop)
    expect(initial?.result.text).toContain('could not be saved')
    expect(onAdopt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durability: 'pending' }))
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'adopted-pending' }))
    const resumed = await engine.compactNow(agent, new AbortController().signal, initial?.commandId)
    expect(resumed).toMatchObject({ compactionId: onAdopt.mock.calls[0][0].compactionId, sourceCommandId: initial?.commandId })
    await expect(engine.compactNow(agent, new AbortController().signal, initial?.commandId)).resolves.toEqual(resumed)
    expect(onAdopt.mock.calls.map(([item]) => item.durability)).toEqual(['pending', 'confirmed'])
    expect(compile).toHaveBeenCalledTimes(1)
    expect((await log(agent)).map(({ type }) => type)).toEqual(['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
    expect(model.requests).toHaveLength(1)
  }, composition)
})

it('reconciles official compact after a one-shot flush failure and a normal later turn, then compacts new history', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const { agent } = await create('flush-manual-recovery', capacityPresets.managed)
      const { session } = agent
      const run = (line: string) => ctx.commands.execute(agent, line, [], new AbortController().signal)
      for (const [file, heading] of [
        ['early.log', 'Initial runner'],
        ['newer.log', 'Follow-up runner'],
      ]) {
        await writeFile(join(workspace, file), readFixtureLines.map((line) => heading + ': ' + line).join('\n'))
      }
      await readFileThroughAgent(model, agent, { file_path: 'early.log' }, 'Review the initial runner data.')
      const old = (await session.readEvents()).find((event) => event.type === 'tool/result')
      assert.ok(old)
      await expect.poll(() => read(ctx, session).presented.get(old.seq)?.complete).toBe(true)
      let written = false
      let failed = false
      const stopEvent = ctx.on('session/event', (subject, event) => {
        if (subject === session && event.type === 'compaction/summary') written = true
      })
      const stopFlush = ctx.on('session/flush', (subject) => {
        if (subject === session && written && !failed) {
          failed = true
          throw new Error('Transient fixture flush failure')
        }
      })
      const interrupted = await run('/compact').finally(() => {
        stopFlush()
        stopEvent()
      })
      expect(interrupted?.result.text).toBe('Contaxis: Compaction was applied, but saving the checkpoint could not be confirmed.')
      const [first] = (await log(agent)).filter((event) => event.type === 'compaction/summary')
      expect(first.data.shadowedSeqs).toContain(old.seq)
      const status = async () => (await run('/ctx'))?.result.text
      expect(await status()).toContain('still needs a durability check')
      await ctx.sessions.flush(session)
      await readFileThroughAgent(model, agent, { file_path: 'newer.log' }, 'Review the follow-up runner data.')
      const later = (await session.readEvents()).find((event) => event.type === 'tool/result' && event.seq > first.seq)
      assert.ok(later)
      await expect.poll(() => read(ctx, session).presented.get(later.seq)?.complete).toBe(true)
      expect(await status()).toContain('still needs a durability check')
      const retry = await run('/compact')
      expect(retry?.result.kind).toBe('success')
      const compacted = (await log(agent)).filter((event) => event.type === 'compaction/summary')
      expect(compacted).toHaveLength(2)
      expect(compacted[0]).toEqual(first)
      expect(compacted[1].data).toMatchObject({ sourceCommandId: retry?.commandId })
      expect(compacted[1].data.shadowedSeqs).toContain(later.seq)
      expect(compacted[1].data.shadowedSeqs).not.toContain(old.seq)
      expect(await status()).toContain(`Latest checkpoint #${compacted[1].seq + 1} (confirmed)`)
      expect(model.requests).toHaveLength(4)
    },
    { engine: ContaxisEngine, preset }
  )
})

it('publishes the confirmed checkpoint even when the deferred operation is the only adoption', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const { agent } = await create('flush-reconcile-status', capacityPresets.managed)
      const { session } = agent
      const run = (line: string) => ctx.commands.execute(agent, line, [], new AbortController().signal)
      await writeFile(join(workspace, 'status.log'), readFixtureLines.join('\n'))
      await readFileThroughAgent(model, agent, { file_path: 'status.log' })
      const original = (await session.readEvents()).find((event) => event.type === 'tool/result')
      assert.ok(original)
      await expect.poll(() => read(ctx, session).presented.get(original.seq)?.complete).toBe(true)
      let written = false
      const stopEvent = ctx.on('session/event', (subject, event) => {
        if (subject === session && event.type === 'compaction/summary') written = true
      })
      const stopFlush = ctx.on('session/flush', (subject) => {
        if (subject === session && written) throw new Error('Fixture flush failure')
      })
      const interrupted = await run('/compact').finally(() => {
        stopFlush()
        stopEvent()
      })
      expect(interrupted?.result.kind).toBe('error')
      const [summary] = (await log(agent)).filter((event) => event.type === 'compaction/summary')
      expect((await run('/ctx'))?.result.text).toContain('still needs a durability check')
      const engine = getEngine(ctx, agent)
      await expect(engine.reconcile(agent)).resolves.toMatchObject({ durability: 'confirmed', summarySeq: summary.seq })
      expect((await run('/ctx'))?.result.text).toContain(`Latest checkpoint #${summary.seq + 1} (confirmed)`)
      expect((await log(agent)).filter((event) => event.type === 'compaction/summary')).toEqual([summary])
    },
    { engine: ContaxisEngine, preset }
  )
})

it('serializes attempts to reconcile, retains the lock on persistent failure or cancellation, and confirms under the current binding', async () => {
  await withCapacityFixture(async ({ ctx, create }) => {
    const { agent } = await create('flush-reconcile-serial', capacityPresets.managed)
    await send(agent, history)
    const { session } = agent
    const engine = getEngine(ctx, agent)
    const compile = vi.fn(local)
    const onAdopt = vi.fn()
    const unbind = engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt })
    const persistent = ctx.on('session/flush', (subject) => {
      if (subject === session) throw new Error('Persistent fixture flush failure')
    })
    const first = await command(ctx, agent)
    try {
      expect(first?.result.text).toContain('could not be saved')
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(engine.compactNow(agent, new AbortController().signal, first?.commandId)).rejects.toThrow('still needs reconciliation')
      }
      expect(onAdopt.mock.calls.map(([value]) => value.durability)).toEqual(['pending'])
      expect(compile).toHaveBeenCalledTimes(1)
    } finally {
      persistent()
    }

    const entered = gate()
    const release = gate()
    const stop = ctx.on('session/flush', async (subject) => {
      if (subject !== session) return
      entered.resolve()
      await release.promise
    })
    const controller = new AbortController()
    const active = engine.compactNow(agent, controller.signal, first?.commandId)
    const settled = active.catch((error: unknown) => error)
    const reason = new Error('Reconciliation cancelled')
    try {
      await Promise.race([
        entered.promise,
        active.then(() => {
          throw new Error('The durability check did not run')
        }),
      ])
      await expect(engine.compactNow(agent, new AbortController().signal, first?.commandId)).rejects.toMatchObject({ code: 'busy' })
      controller.abort(reason)
      unbind()
    } finally {
      release.resolve()
      stop()
    }
    await expect(settled).resolves.toBe(reason)
    expect(onAdopt).toHaveBeenCalledTimes(1)
    const refreshed = vi.fn()
    engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt: refreshed })
    await expect(engine.compactNow(agent, new AbortController().signal, first?.commandId)).resolves.toMatchObject({ sourceCommandId: first?.commandId })
    expect(refreshed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durability: 'confirmed' }))
    expect((await log(agent)).filter((event) => event.type === 'compaction/summary')).toHaveLength(1)
    expect(compile).toHaveBeenCalledTimes(1)
  }, composition)
})

it('also reconciles a pending manual receipt before a new planned compaction', async () => {
  await withCapacityFixture(async ({ ctx, create }) => {
    const { agent } = await create('flush-reconcile-planned', capacityPresets.managed)
    await send(agent, history)
    const engine = getEngine(ctx, agent)
    const onAdopt = vi.fn()
    const compile = vi.fn(local)
    const { session } = agent
    engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt })
    const fault = ctx.on('session/flush', (subject) => {
      if (subject === session) throw new Error('Fixture flush failure')
    })
    expect((await command(ctx, agent).finally(fault))?.result.kind).toBe('error')
    const old = onAdopt.mock.calls[0][0]
    await send(agent, history)
    const fresh = session.surface.nodes.slice(-2)
    expect(fresh.every((seq) => seq > old.endSeq)).toBe(true)
    const run = vi.fn(async (signal: AbortSignal) =>
      engine.compactPlanned(
        agent,
        {
          trigger: 'pressure',
          shadowedSeqs: fresh,
          contentGeneration: session.surface.contentGeneration,
        },
        signal
      )
    )
    ctx.on('agent/pre-step', async (input, next) => {
      const decision = await next()
      if (input.agent === agent && input.turn === 3) await run(input.signal)
      return decision
    })
    await send(agent, 'Continue after checking the old adoption.')
    expect(run).toHaveResolvedTimes(1)
    expect(onAdopt.mock.calls.map(([{ compactionId, durability }]) => [compactionId, durability])).toEqual([
      [old.compactionId, 'pending'],
      [old.compactionId, 'confirmed'],
      [expect.not.stringMatching(old.compactionId), 'confirmed'],
    ])
    expect((await log(agent)).filter((event) => event.type === 'compaction/summary').map((event) => event.data.shadowedSeqs)).toEqual([old.shadowedSeqs, fresh])
    expect(compile).toHaveBeenCalledTimes(2)
  }, composition)
})

it('settles the same planned operation without recompiling when its own adoption made the selection stale', async () => {
  await withCapacityFixture(async ({ ctx, create }) => {
    const { agent } = await create('flush-reconcile-replayed-plan', capacityPresets.managed)
    await send(agent, history)
    const { session } = agent
    const engine = getEngine(ctx, agent)
    const compile = vi.fn(local)
    const onAdopt = vi.fn()
    engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt })
    const plan = { trigger: 'pressure', shadowedSeqs: session.surface.nodes.slice(-2), contentGeneration: session.surface.contentGeneration } as const
    const run = vi.fn(async (signal: AbortSignal) => {
      const fault = ctx.on('session/flush', (subject) => {
        if (subject === session) throw new Error('Fixture planned flush failure')
      })
      await expect(engine.compactPlanned(agent, plan, signal).finally(fault)).rejects.toMatchObject({ code: 'persistence' })
      const recovered = await engine.compactPlanned(agent, plan, signal)
      expect(recovered.shadowedSeqs).toEqual(plan.shadowedSeqs)
      await expect(engine.compactPlanned(agent, plan, signal)).resolves.toEqual(recovered)
    })
    ctx.on('agent/pre-step', async (input, next) => {
      const decision = await next()
      if (input.agent === agent && input.turn === 2) await run(input.signal)
      return decision
    })
    await send(agent, 'Continue once the first range has been compacted.')
    expect(run).toHaveResolvedTimes(1)
    expect(onAdopt.mock.calls.map(([item]) => item.durability)).toEqual(['pending', 'confirmed'])
    expect((await log(agent)).filter((event) => event.type === 'compaction/summary')).toHaveLength(1)
    expect(compile).toHaveBeenCalledTimes(1)
  }, composition)
})

it('leaves an unverified adoption window locked after a later flush', async () => {
  await withCapacityFixture(async ({ ctx, create }) => {
    const { agent } = await create('flush-reconcile-unverified', capacityPresets.managed)
    await send(agent, history)
    const { session } = agent
    const engine = getEngine(ctx, agent)
    const compile = vi.fn(local)
    const onAdopt = vi.fn()
    const onFailure = vi.fn()
    engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt, onFailure })
    let checkpointSeq: number | undefined
    const listener = ctx.on('session/event', (subject, event) => {
      if (subject === session && event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint') checkpointSeq = event.seq
    })
    const readEvents = session.readEvents.bind(session)
    const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
      const events = await readEvents(from, to)
      return checkpointSeq !== undefined && events.some((event) => event.type === 'compaction/start')
        ? events.filter((event) => event.seq !== checkpointSeq)
        : events
    })
    try {
      await expect(engine.compactNow(agent, new AbortController().signal)).rejects.toThrow('could not verify the compaction transaction')
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'unknown' }))
      expect(onAdopt).not.toHaveBeenCalled()
    } finally {
      listener()
      spy.mockRestore()
    }
    expect((await log(agent)).filter((event) => event.type === 'compaction/summary')).toHaveLength(1)
    expect(await ctx.sessions.flush(session)).toBe(true)
    await send(agent, history)
    await expect(engine.compactNow(agent, new AbortController().signal)).rejects.toThrow('still needs reconciliation')
    expect(compile).toHaveBeenCalledTimes(1)
    expect(onAdopt).not.toHaveBeenCalled()
  }, composition)
})

it('uses one local summary for official compact, preserves command identity, and reads the real checkpoint after reopen', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model }) => {
    const handle = await create('manual-capacity', capacityPresets.managed)
    const { agent } = handle
    const engine = getEngine(ctx, agent)
    expect(engine.config.auto).toBe(false)
    expect(ctx.agentPresets.serviceFor(agent, 'toolResultPruner')).toBeUndefined()
    expect((await command(ctx, agent))?.result.kind).toBe('error')
    expect(await log(agent)).toEqual([])
    await send(agent, history)
    const compile = vi.fn<EnginePolicy['compile']>(local)
    const onAdopt = vi.fn<NonNullable<EnginePolicy['onAdopt']>>()
    const unbind = engine.bindPolicy(agent, { canCommit: () => true, compile, onAdopt })
    expect(() => engine.bindPolicy(agent, { canCommit: () => true, compile })).toThrow(ManualCompactionError)
    const invocation = await command(ctx, agent)
    expect(invocation?.result.kind).toBe('success')
    expect(compile).toHaveBeenCalledTimes(1)
    expect(compile.mock.calls[0][0]).toMatchObject({ trigger: 'manual', sourceCommandId: invocation?.commandId })
    const rows = await log(agent)
    expect(rows.map((row) => row.type)).toEqual(['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
    const [start, summary, checkpoint, end] = rows
    expect(summary.data).toMatchObject({ rawOutput: local().rawOutput, sourceCommandId: invocation?.commandId, provider: 'local', model: 'contaxis-handoff' })
    expect(summary.data).not.toHaveProperty('llmStreamCall')
    expect(onAdopt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        startSeq: start.seq,
        summarySeq: summary.seq,
        checkpointSeq: checkpoint.seq,
        endSeq: end.seq,
        durability: 'confirmed',
        sourceCommandId: invocation?.commandId,
      })
    )
    expect(model.requests).toHaveLength(1)
    unbind()
    await handle.dispose()
    const reopened = await resume(agent.session.id, capacityPresets.managed)
    expect(await readCompactionAdoption(reopened.agent.session, checkpoint.seq)).toMatchObject({ start, summary, checkpoint, end })
  }, composition)
})

it('uses exact ordered planned nodes inside a real turn and protects the same history on both entries', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('automatic-capacity', capacityPresets.managed)
    await send(agent, history)
    const engine = getEngine(ctx, agent)
    const compile = vi.fn<EnginePolicy['compile']>(local)
    const onAdopt = vi.fn()
    let allowed = false
    engine.bindPolicy(agent, { canCommit: () => allowed, compile, onAdopt })
    const nodes = agent.session.surface.nodes.filter((seq) => seq !== agent.session.surface.systemNodes[0]?.seq)
    const plan = {
      trigger: 'pressure',
      shadowedSeqs: [...nodes],
      contentGeneration: agent.session.surface.contentGeneration,
      basis: 'fixture-request',
    } as const
    expect((await command(ctx, agent))?.result.kind).toBe('error')
    expect(compile).not.toHaveBeenCalled()
    expect((await log(agent)).map(({ type }) => type)).toEqual(['compaction/start', 'compaction/end'])
    allowed = true
    await expect(engine.compactPlanned(agent, { ...plan, shadowedSeqs: [...nodes].reverse() }, new AbortController().signal)).rejects.toMatchObject({
      code: 'changed',
    })
    const run = vi.fn(async () => {
      const result = await engine.compactPlanned(agent, plan, new AbortController().signal)
      expect(result.shadowedSeqs).toEqual(nodes)
    })
    ctx.on('agent/pre-step', async (input, next) => {
      const decision = await next()
      if (input.agent === agent && input.turn === 2 && input.step === 1) await run()
      return decision
    })
    await send(agent, 'Continue on the current task.')
    expect(run).toHaveResolvedTimes(1)
    expect(compile.mock.calls[0][0]).toMatchObject({ trigger: 'pressure', shadowedSeqs: [...nodes] })
    expect(model.requests).toHaveLength(2)
    expect(model.requests.at(-1)?.messages.some((message) => message.source?.kind === 'compact-checkpoint')).toBe(true)
    expect(onAdopt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durability: 'confirmed' }))
  }, composition)
})
