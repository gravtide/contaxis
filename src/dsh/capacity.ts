import { assembleCapacityCut, compileCapacityHandoff } from '../context/assembly'
import { assessPressure } from '../compaction/pressure'
import type { CompiledHandoff } from '../compaction/handoff'
import { measureCapacityBudget, sameRoute } from './capacity-budget'
import { extractEvidence } from './evidence'
import type { EnginePolicy, EngineInput, EngineAdoption, CompactionPlan } from './engine-policy'
import { localManagementAccess } from './ownership'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { ManualCompactionError, toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { isDeepStrictEqual } from 'node:util'
import { enumerateSafeCuts, type CutNode, type SafeCut } from '../compaction/selection'
import type { RequestKey } from '../session/requests'
import type { ContaxisObserver } from './observer'
import { createGrowthTracker } from './growth'
import { readRecallEvent } from '../recovery/recall'
import { readToolReplacement } from './tool-replacement'

type View = ReturnType<ContaxisObserver['read']>

export interface CapacityStep extends RequestKey {
  readonly admitted: readonly UserMessage[]
  readonly target: ModelSelection
}

// Includes the pinned DSH checkpoint preamble, opening and closing tags, and block separators.
const checkpointFrameAllowance = 128

export function estimateCapacityHandoff(meter: Pick<TokenMeter, 'estimateMessage'>, text: string): number {
  return meter.estimateMessage(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })) + checkpointFrameAllowance
}

function oldEnough(seq: number, openTurnStart: number | null | undefined) {
  return openTurnStart !== undefined && (openTurnStart === null || seq < openTurnStart)
}

/** Synchronous guard reused by compaction policy after every asynchronous input. */
export function canExitCapacityRange(ctx: Context, agent: Agent, view: View, range: readonly number[], retained: readonly number[]): boolean {
  const { session } = agent
  const seqs = session.surface.nodes
  const start = seqs.indexOf(SessionSeq(range[0]))
  const boundary = ctx.get('agents')?.turnBoundaryOf(session).openTurnStartSeq
  const snapshot = view.snapshot
  if (
    !range.length ||
    !snapshot ||
    snapshot.uncertain ||
    start < 0 ||
    !isDeepStrictEqual(
      snapshot.visible.map(({ seq }) => seq),
      seqs
    )
  )
    return false
  if (!toolPairingBalancedBefore(session, seqs[start]) || !toolPairingBalancedAfter(session, SessionSeq(range[range.length - 1]))) return false
  return range.every((seq, index) => {
    const node = snapshot.visible[start + index]
    return (
      node?.seq === seq &&
      node.role !== 'system' &&
      node.role !== 'developer' &&
      seq >= session.inheritedEventCount &&
      oldEnough(seq, boundary) &&
      !retained.includes(seq) &&
      (node.role !== 'tool' ||
        view.presented.get(seq)?.complete === true ||
        (node.replaced.length === 1 && node.sources.some((source) => view.presented.get(source)?.complete === true)))
    )
  })
}

/** Obtain old-turn boundaries from committed step markers and the actual visible positions. */
export async function capacityCuts(ctx: Context, agent: Agent, view: View, step: CapacityStep, retained: readonly number[], hard: boolean): Promise<SafeCut[]> {
  const { session } = agent
  const { snapshot } = view
  if (!snapshot || snapshot.uncertain || !snapshot.visible.length) return []
  const generation = session.surface.contentGeneration
  const boundary = ctx.get('agents')?.turnBoundaryOf(session)
  if (!boundary || boundary.openTurnStartSeq === null || boundary.lastTurn !== step.turn) return []
  const { visible } = snapshot
  const seqs = [...session.surface.nodes]
  if (
    !isDeepStrictEqual(
      visible.map(({ seq }) => seq),
      seqs
    )
  )
    return []
  const startIndex = visible[0].role === 'system' ? 1 : 0
  if (startIndex >= visible.length) return []
  // Only inspect history when the measured budget calls for a cut.
  const earliest = visible.reduce<number>((min, { seq }) => Math.min(min, seq), boundary.openTurnStartSeq)
  const from = Math.max(session.inheritedEventCount, earliest - 256)
  const events = await session.readEvents(SessionLogOffset(from), SessionLogOffset(boundary.openTurnStartSeq))
  const userTurnStarts = new Set<number>()
  let firstUser = false
  for (const event of events) {
    if (event.type === 'step/start') firstUser = event.data.step === 1
    else if (event.type === 'step/end' || event.type === 'turn/end' || event.type === 'turn/start') firstUser = false
    else if (firstUser && event.type === 'user/message' && event.data.source.kind === 'user') {
      userTurnStarts.add(event.seq)
      firstUser = false
    }
  }
  const nodes: CutNode[] = visible.map(({ seq, role, sources, replaced }, index) => ({
    seq,
    boundary: userTurnStarts.has(seq) ? 'user-turn' : undefined,
    unsafeBefore: !toolPairingBalancedBefore(session, seqs[index]),
    protected:
      role === 'system' ||
      role === 'developer' ||
      seq < session.inheritedEventCount ||
      !oldEnough(seq, boundary.openTurnStartSeq) ||
      retained.includes(seq) ||
      (role === 'tool' && !view.presented.get(seq)?.complete && !(replaced.length === 1 && sources.some((source) => view.presented.get(source)?.complete))),
  }))
  // An entering first step owns a new user turn even though its ordinary input is not in the log yet.
  const incoming =
    step.step === 1 &&
    boundary.lastStepBoundary?.kind === 'end' &&
    boundary.lastStepBoundary.seq < boundary.openTurnStartSeq &&
    step.admitted.some((message) => message.source.kind === 'user') &&
    toolPairingBalancedAfter(session, seqs[seqs.length - 1])
  const sentinel = session.seq
  if (incoming) nodes.push({ seq: sentinel, boundary: 'user-turn', protected: true })
  if (generation !== session.surface.contentGeneration) return []
  const cuts = enumerateSafeCuts(nodes, startIndex, hard)
  if (!incoming) return cuts
  return cuts.map((cut) => ({
    kind: cut.kind,
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    removedCount: cut.removedCount,
    get removed() {
      return cut.removed
    },
    get retained() {
      return cut.retained.slice(0, -1)
    },
  }))
}

/** A retained M2 placeholder must continue to have its proven representative. */
export async function preservesRepresentatives(session: Session, cut: Pick<SafeCut, 'removed' | 'retained'>) {
  const removed = new Set(cut.removed)
  for (const seq of cut.retained) {
    const event = await readRecallEvent(session, seq)
    if (!event) return false
    if (event.type !== 'tool/result' || event.surfaceOp === 'append') continue
    const provenance = await readToolReplacement(session, event)
    if (!provenance || (provenance.representativeSeq !== undefined && removed.has(provenance.representativeSeq))) return false
  }
  return true
}

type PolicyEngine = Context['compaction'] & {
  bindPolicy(agent: Agent, policy: EnginePolicy): () => void
  compactPlanned(agent: Agent, plan: CompactionPlan, signal: AbortSignal): Promise<unknown>
}

type EngineClass = abstract new (...args: never[]) => PolicyEngine

type CapacityOptions = {
  readonly engine: EngineClass
  protects(agent: Agent, input?: readonly UserMessage[]): boolean
  retainedReadSeqs(agent: Agent): readonly number[]
}

interface PendingPlan {
  readonly plan: CompactionPlan
  readonly handoff: CompiledHandoff
  readonly step: CapacityStep
}

export function createCapacityManagement(ctx: Context, options: CapacityOptions) {
  const bindings = new Map<Agent, { engine: PolicyEngine; dispose: () => void }>()
  const pending = new WeakMap<Agent, PendingPlan>()
  const adoptions = new WeakMap<Agent, EngineAdoption>()
  const growth = createGrowthTracker(ctx)

  function currentEngine(agent: Agent): PolicyEngine | undefined {
    const engine = localManagementAccess(ctx, agent, true).engine
    if (!(engine instanceof options.engine)) return undefined
    return (engine as PolicyEngine & { [symbols.original]?: PolicyEngine })[symbols.original] ?? engine
  }

  function release(agent: Agent) {
    const binding = bindings.get(agent)
    if (!binding) return
    bindings.delete(agent)
    binding.dispose()
  }

  function bind(agent: Agent): PolicyEngine | undefined {
    const engine = currentEngine(agent)
    const previous = bindings.get(agent)
    if (previous?.engine === engine) return engine
    release(agent)
    if (!engine) return undefined

    function canCommit(input: EngineInput): boolean {
      if (input.agent !== agent || input.session !== agent.session || input.signal.aborted || currentEngine(agent) !== engine) return false
      if (input.contentGeneration !== agent.session.surface.contentGeneration || !isDeepStrictEqual(input.surfaceSeqs, agent.session.surface.nodes))
        return false
      const proposal = pending.get(agent)
      if (
        input.trigger !== 'manual' &&
        (!proposal ||
          proposal.plan.trigger !== input.trigger ||
          proposal.plan.contentGeneration !== input.contentGeneration ||
          !isDeepStrictEqual(proposal.plan.shadowedSeqs, input.shadowedSeqs) ||
          !sameRoute(proposal.step.target, agent.model.current()) ||
          proposal.step.target.reasoningEffort !== agent.model.current()?.reasoningEffort)
      )
        return false
      if (options.protects(agent, input.trigger === 'manual' ? [] : proposal?.step.admitted)) return false
      return canExitCapacityRange(ctx, agent, ctx.contaxisHost.read(agent.session), input.shadowedSeqs, options.retainedReadSeqs(agent))
    }

    const dispose = engine.bindPolicy(agent, {
      canCommit,
      async compile(input) {
        if (!canCommit(input)) return undefined
        let handoff = input.trigger === 'manual' ? undefined : pending.get(agent)?.handoff
        if (!handoff) {
          const removed = new Set(input.shadowedSeqs)
          if (!(await preservesRepresentatives(input.session, { removed: input.shadowedSeqs, retained: input.surfaceSeqs.filter((seq) => !removed.has(seq)) })))
            return undefined
          const sources = await extractEvidence(input.session, input.shadowedSeqs, input.signal)
          if (sources) handoff = compileCapacityHandoff(sources)
        }
        if (!handoff || !canCommit(input) || !(await ctx.get('sessions')?.flush(input.session)) || !canCommit(input)) return undefined
        return { summary: [{ type: 'text', text: handoff.text }], rawOutput: handoff.rawOutput }
      },
      onAdopt(receipt) {
        adoptions.set(agent, receipt)
      },
    })
    bindings.set(agent, { engine, dispose })
    return engine
  }

  ctx.effect(() => () => {
    for (const agent of bindings.keys()) release(agent)
  })
  ctx.on('agent/created', ({ agent }) => {
    bind(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => release(agent))
  ctx.on('session/event', (session, event) => {
    const agent = ctx.get('agents')?.get(session.id)
    if (!agent || agent.session !== session) return
    if (event.type === 'agent-preset/selected') bind(agent)
  })

  async function onStep(agent: Agent, step: CapacityStep, signal: AbortSignal) {
    if (signal.aborted) return
    try {
      const engine = bind(agent)
      if (!engine) return
      const budget = await measureCapacityBudget({ agent, signal, admitted: step.admitted, target: step.target })
      if (!budget || signal.aborted || currentEngine(agent) !== engine) return
      const pressure = assessPressure(budget, await growth.preview(agent, signal, step, budget, step.admitted))
      if (pressure.kind !== 'evaluate' || options.protects(agent, step.admitted)) return
      const { session } = agent
      const generation = session.surface.contentGeneration
      const current = () =>
        !signal.aborted &&
        session.seq === budget.measurement.logRevision &&
        generation === session.surface.contentGeneration &&
        currentEngine(agent) === engine &&
        sameRoute(step.target, agent.model.current()) &&
        step.target.reasoningEffort === agent.model.current()?.reasoningEffort &&
        !options.protects(agent, step.admitted)
      const view = ctx.contaxisHost.read(session)
      const cuts = await capacityCuts(ctx, agent, view, step, options.retainedReadSeqs(agent), pressure.hard)
      if (!cuts.length || !current()) return
      const meter = agent.ctx.get('tokenMeter')
      if (!meter) return
      const selected = await assembleCapacityCut({
        budget,
        pressure,
        cuts,
        prices: new Map(budget.measurement.nodes.map(({ seq, tokens }) => [seq, tokens])),
        signal,
        readSources: async (cut) => {
          const seqs = cut.removed
          if (!canExitCapacityRange(ctx, agent, view, seqs, options.retainedReadSeqs(agent)) || !(await preservesRepresentatives(session, cut)))
            return undefined
          return extractEvidence(session, seqs, signal)
        },
        priceHandoff: (text) => estimateCapacityHandoff(meter, text),
        isCurrent: current,
      })
      if (selected.kind !== 'selected' || !current()) return
      const plan: CompactionPlan = { trigger: 'pressure', shadowedSeqs: selected.cut.removed, contentGeneration: generation }
      const proposal = { plan, handoff: selected.candidate.value, step }
      pending.set(agent, proposal)
      try {
        await engine.compactPlanned(agent, plan, signal)
      } finally {
        if (pending.get(agent) === proposal) pending.delete(agent)
      }
    } catch {
      // A capacity plan cannot block admission of the original input.
    }
  }

  async function compact({ agent, signal, commandId }: CommandInvocation): Promise<CommandResult> {
    try {
      const engine = bind(agent)
      if (!engine) return { kind: 'error', text: 'Capacity management is unavailable in this preset.' }
      const result = await engine.compactNow(agent, signal, commandId)
      return result
        ? {
            kind: 'success',
            text: 'Compacted ' + result.shadowedSeqs.length + ' history items (~' + result.shadowedTokenCount + ' tokens).',
            sourceEventSeq: result.summarySeq,
          }
        : { kind: 'success', text: 'No compactable history yet.' }
    } catch (error) {
      if (signal.aborted) return { kind: 'error', text: 'Compaction cancelled.' }
      if (error instanceof ManualCompactionError) return { kind: 'error', text: error.message }
      throw error
    }
  }

  return {
    onStep,
    compact,
    status(agent: Agent) {
      if (!currentEngine(agent)) return 'Capacity management blocked: controlled engine unavailable.'
      const adopted = adoptions.get(agent)
      return adopted
        ? 'Capacity management ready. Latest checkpoint #' + adopted.checkpointSeq + ' (' + adopted.durability + ').'
        : 'Capacity management ready.'
    },
  }
}
