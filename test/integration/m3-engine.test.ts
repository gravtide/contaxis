import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { expect, it, vi } from 'vitest'
import ContaxisEngine, { readCompactionAdoption, type EnginePolicy } from '../../src/dsh/engine'
import * as preset from '../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { send } from '../support/dsh-fixture'

const composition = { engine: ContaxisEngine, preset: { inject: preset.inject, apply: preset.apply } }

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
    const unbind = engine.bindPolicy(agent, { canCommit: () => true, compile: local, onAdopt, onFailure })
    const stop = ctx.on('session/flush', () => {
      throw new Error('Fixture flush failure')
    })
    try {
      expect((await command(ctx, agent))?.result.text).toContain('could not be saved')
    } finally {
      stop()
    }
    expect(onAdopt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durability: 'pending' }))
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'adopted-pending' }))
    unbind()
    engine.bindPolicy(agent, { canCommit: () => true, compile: local })
    expect((await command(ctx, agent))?.result.kind).toBe('error')
    expect(await engine.reconcile(agent)).toMatchObject({ durability: 'confirmed' })
    expect(onAdopt).toHaveBeenCalledTimes(1)
    expect((await log(agent)).map(({ type }) => type)).toEqual(['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
    expect(model.requests).toHaveLength(1)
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
