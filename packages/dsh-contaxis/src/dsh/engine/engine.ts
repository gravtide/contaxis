import { Context, symbols } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import { ManualCompactionError, type CompactionResult } from '@deepseek-ai/dsh-compaction'
import { commitManualCompaction } from './engine-manual'
import { BasicCompactionEngine, type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Message, TextBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { handoffModel, handoffProvider } from '../../compaction/handoff'
import { offloadLookup } from '../../session/offloads'
import { sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey } from '../../session/sources'
import { stillCurrent, type OwnedAdvance, type SurfaceProof } from '../verified-ledger'
import { ManualCompactionRefusal, RepeatedCompactionFailure } from './engine-failure'
import type { CompactionPlan, EngineAdoption, EngineFailure, EngineInput, EnginePolicy, LocalSummary } from './engine-policy'
import { checkCompactionAdoption, type CompactionAdoption } from './engine-receipt'
import {
  captureSurface,
  containsRange,
  engineReplayMessages,
  matchCompactionRegion,
  protectedRegion,
  sameSurface,
  type CompactionSurface,
} from './engine-selection'

export type { CompactionPlan, EngineAdoption, EngineFailure, EngineInput, EnginePolicy, LocalSummary } from './engine-policy'
export { readCompactionAdoption } from './engine-receipt'

interface Binding {
  readonly session: Session
  readonly policy: EnginePolicy
}

interface TransactionState {
  failedSurface?: string
  readonly failed: Map<string, { error: unknown }>
  pending?: { readonly adoption: CompactionAdoption; readonly window: Window; readonly plan?: CompactionPlan }
  confirmed?: { readonly adoption: CompactionAdoption; readonly plan?: CompactionPlan }
  uncertain?: true
}

type Mode =
  | { readonly kind: 'manual'; readonly commandId?: CommandId }
  | { readonly kind: 'planned'; readonly plan: CompactionPlan; readonly selected: readonly SessionSeq[] }

type Window = Parameters<typeof checkCompactionAdoption>[1]

interface Operation {
  readonly binding: Binding
  readonly agent: Agent
  readonly mode: Mode
  readonly surface: CompactionSurface
  readonly controller: AbortController
  input?: EngineInput
  compiled?: LocalSummary
  selectedManual?: boolean
  from: number
  /** Log boundary bound by this owner immediately before calling the host compaction entry. */
  hostBoundary?: { readonly seq: number; readonly turn: number | null; readonly commandId?: CommandId }
}

function error(code: 'busy' | 'cancelled' | 'changed' | 'summary' | 'commit' | 'persistence', message: string): ManualCompactionError {
  return new ManualCompactionError(code, message)
}

function trigger(mode: Mode): EngineInput['trigger'] {
  return mode.kind === 'manual' ? 'manual' : mode.plan.trigger
}

function receipt(adoption: CompactionAdoption, durability: EngineAdoption['durability']): EngineAdoption {
  return {
    compactionId: adoption.start.data.compactionId,
    startSeq: adoption.start.seq,
    summarySeq: adoption.summary.seq,
    checkpointSeq: adoption.checkpoint.seq,
    ...(adoption.end && { endSeq: adoption.end.seq }),
    ...(adoption.start.data.sourceCommandId !== undefined && { sourceCommandId: adoption.start.data.sourceCommandId }),
    shadowedSeqs: [...adoption.summary.data.shadowedSeqs],
    durability,
  }
}

function cloneText(blocks: readonly TextBlock[]): TextBlock[] {
  return blocks.map((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') throw error('summary', 'Contaxis compaction needs plain text blocks')
    return { type: 'text', text: block.text }
  })
}

function originalAgent(agent: Agent): Agent {
  return (agent as Agent & { readonly [symbols.original]?: Agent })[symbols.original] ?? agent
}

function compactionResult(adoption: CompactionAdoption & { readonly end: NonNullable<CompactionAdoption['end']> }): CompactionResult {
  const { compactionId, sourceCommandId, summary, shadowedRange, shadowedSeqs, shadowedTokenCount } = adoption.summary.data
  return {
    compactionId,
    sourceCommandId,
    summary: structuredClone(summary),
    shadowedRange: { ...shadowedRange },
    shadowedSeqs: [...shadowedSeqs],
    shadowedTokenCount,
    startSeq: adoption.start.seq,
    summarySeq: adoption.summary.seq,
    endSeq: adoption.end.seq,
  }
}

function samePlan(left: CompactionPlan | undefined, right: CompactionPlan): boolean {
  return (
    !!left &&
    left.trigger === right.trigger &&
    left.basis === right.basis &&
    left.contentGeneration === right.contentGeneration &&
    isDeepStrictEqual(left.shadowedSeqs, right.shadowedSeqs)
  )
}

/** Local-only summarization over the host's own metered replacement transaction. */
export class ContaxisEngine extends BasicCompactionEngine {
  private readonly engineIdentity = Symbol('ContaxisEngine')
  private readonly bindings = new WeakMap<Agent, Binding>()
  private readonly transactions = new WeakMap<Session, TransactionState>()
  private readonly running = new WeakMap<Session, Operation>()
  private readonly reconciling = new WeakSet<Session>()
  private readonly liveOperations = new Set<Operation>()
  private active = true

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx, { ...config, auto: false })
    ctx.effect(() => () => {
      this.active = false
      for (const operation of this.liveOperations) operation.controller.abort(error('changed', 'The Contaxis engine was unloaded'))
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(originalAgent(agent))
    })
  }

  /** One policy per live Agent on this exact retained preset revision. */
  bindPolicy(agent: Agent, policy: EnginePolicy): () => void {
    agent = originalAgent(agent)
    if (!this.owns(agent)) throw error('changed', 'The agent does not belong to this Contaxis engine')
    if (this.bindings.has(agent)) throw error('busy', 'The agent already has a Contaxis compaction policy')
    const binding: Binding = { session: agent.session, policy }
    this.bindings.set(agent, binding)
    return () => {
      if (this.bindings.get(agent) === binding) this.release(agent)
    }
  }

  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    const operation = this.running.get(binding.session)
    if (operation?.binding === binding) operation.controller.abort(error('changed', 'The Contaxis compaction policy was released'))
  }

  private owns(agent: Agent): boolean {
    if (!this.active || this.ctx.get('agents')?.get(agent.session.id) !== agent || this.ctx.get('sessions')?.get(agent.session.id) !== agent.session)
      return false
    const registry = this.ctx.get('agentPresets')
    const resolved = registry?.serviceFor(agent, 'compaction')
    const root = this.ctx[Context.root]
    return (
      resolved instanceof ContaxisEngine &&
      resolved.engineIdentity === this.engineIdentity &&
      !registry?.serviceFor(agent, 'toolResultPruner') &&
      !this.ctx.get('toolResultPruner') &&
      !root.get('toolResultPruner') &&
      !root.get('compaction')
    )
  }

  /** The unified capacity scheduler supplies the complete ordered selection before invoking the host. */
  async compactPlanned(agent: Agent, plan: CompactionPlan, signal: AbortSignal): Promise<CompactionResult> {
    signal.throwIfAborted()
    agent = originalAgent(agent)
    const surface = captureSurface(agent.session)
    const state = this.transactions.get(agent.session)
    // A retry of the exact plan may find its own checkpoint already occupying the old range.
    if (samePlan(state?.pending?.plan, plan) || samePlan(state?.confirmed?.plan, plan)) {
      const result = await this.execute(agent, signal, { kind: 'planned', plan, selected: plan.shadowedSeqs.map(SessionSeq) }, surface)
      if (result) return result
      throw error('commit', 'The selected compaction produced no result')
    }
    if (
      surface.contentGeneration !== plan.contentGeneration ||
      plan.shadowedSeqs.length === 0 ||
      !plan.shadowedSeqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0)
    )
      throw error('changed', 'The planned compaction range is stale')
    const selected = plan.shadowedSeqs.map(SessionSeq)
    if (!containsRange(surface.nodes, selected)) throw error('changed', 'The planned compaction range does not match the current surface order')
    const result = await this.execute(agent, signal, { kind: 'planned', plan, selected }, surface)
    if (!result) throw error('commit', 'The selected compaction produced no result')
    return result
  }

  override compactNow(agent: Agent, signal: AbortSignal, sourceCommandId?: CommandId): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    agent = originalAgent(agent)
    return this.execute(agent, signal, { kind: 'manual', commandId: sourceCommandId }, captureSurface(agent.session))
  }

  override async compactIfNeeded(): Promise<null> {
    return null
  }

  override async compactRegion(): Promise<CompactionResult> {
    throw error('summary', 'Contaxis compaction requires an ordered plan')
  }

  private async execute(agent: Agent, signal: AbortSignal, mode: Mode, surface: CompactionSurface): Promise<CompactionResult | null> {
    const binding = this.bindings.get(agent)
    const session = agent.session
    if (!binding || binding.session !== session || !this.owns(agent)) throw error('summary', 'No authorized Contaxis compaction policy for this agent')
    let state = this.transactions.get(session)
    if (!state) {
      state = { failed: new Map() }
      this.transactions.set(session, state)
    }
    if (this.running.has(session) || this.reconciling.has(session)) throw error('busy', 'A Contaxis compaction is already active')
    const ownsBinding = () => this.bindings.get(agent) === binding && this.owns(agent)
    const sameOperation = (attempt: { adoption: CompactionAdoption; plan?: CompactionPlan }) =>
      mode.kind === 'planned'
        ? samePlan(attempt.plan, mode.plan)
        : mode.commandId !== undefined && mode.commandId === attempt.adoption.start.data.sourceCommandId
    if (state.pending) {
      const pending = state.pending
      const adoption = await this.reconcilePending(agent, binding, state, signal)
      signal.throwIfAborted()
      if (!ownsBinding()) throw error('changed', 'The Contaxis compaction policy changed during reconciliation')
      if (adoption?.end && sameOperation(pending)) {
        return compactionResult({ ...adoption, end: adoption.end })
      }
      if (!sameSurface(session, surface)) throw error('changed', 'The Contaxis compaction surface changed during reconciliation')
    }
    if (state.pending || state.uncertain) throw error('commit', 'An earlier Contaxis compaction still needs reconciliation')
    const confirmed = state.confirmed
    if (confirmed?.adoption.end && sameOperation(confirmed)) return compactionResult({ ...confirmed.adoption, end: confirmed.adoption.end })
    if (this.running.has(session) || this.reconciling.has(session)) throw error('busy', 'A Contaxis compaction is already active')
    const turn = mode.kind === 'manual' ? null : this.ctx.get('agents')?.turnBoundaryOf(session).lastTurn
    if (turn === undefined) throw error('changed', 'No Contaxis compaction turn could be verified')
    const key = JSON.stringify([trigger(mode), mode.kind === 'planned' && mode.plan.basis, mode.kind === 'planned' && mode.selected])
    const failedSurface = JSON.stringify([surface.contentGeneration, surface.nodes.at(-1)])
    if (state.failedSurface !== failedSurface) {
      state.failedSurface = failedSurface
      state.failed.clear()
    }
    const previousFailure = state.failed.get(key)
    if (previousFailure) throw new RepeatedCompactionFailure(previousFailure.error)

    const operation: Operation = { binding, agent, mode, surface, controller: new AbortController(), from: session.seq }
    const operationSignal = AbortSignal.any([signal, operation.controller.signal])
    this.running.set(session, operation)
    this.liveOperations.add(operation)
    let result: CompactionResult | null = null
    let failure: { error: unknown } | undefined
    try {
      try {
        if (mode.kind === 'manual') {
          const selected = binding.policy.selectManual ? await this.compactSelectedManual(operation, operationSignal, ownsBinding) : undefined
          if (selected) result = selected
          else {
            operation.hostBoundary = { seq: session.seq, turn: null, ...(mode.commandId !== undefined && { commandId: mode.commandId }) }
            operationSignal.throwIfAborted()
            if (!ownsBinding() || !sameSurface(session, surface)) throw error('changed', 'The Contaxis compaction basis changed before the host transaction')
            result = await super.compactNow(agent, operationSignal, mode.commandId)
          }
        } else {
          operation.hostBoundary = { seq: session.seq, turn: turn ?? null }
          operationSignal.throwIfAborted()
          if (!ownsBinding() || !sameSurface(session, surface)) throw error('changed', 'The Contaxis compaction basis changed before the host transaction')
          result = await super.compactRegion(mode.selected[0], mode.selected.at(-1)!, agent, operationSignal)
        }
      } catch (error) {
        failure = { error }
      }
      const window: Window = {
        from: operation.from,
        to: session.seq,
        before: surface.nodes,
        turn,
        ...(mode.kind === 'manual' && { sourceCommandId: mode.commandId }),
        selected: operation.input?.shadowedSeqs,
        compiled: operation.compiled,
        result: result ?? undefined,
      }
      if (
        result !== null ||
        (!operation.selectedManual && session.seq !== operation.from) ||
        (operation.selectedManual && operation.compiled && session.seq !== operation.from)
      ) {
        const checked = await checkCompactionAdoption(session, window).catch(() => ({ kind: 'unknown' }) as const)
        if (checked.kind === 'adopted') {
          const { adoption } = checked
          const confirmed = !failure && (await this.confirmDurability(session, adoption, mode.kind === 'planned', ownsBinding))
          const attempt = { adoption, plan: mode.kind === 'planned' ? { ...mode.plan, shadowedSeqs: [...mode.selected] } : undefined }
          if (!confirmed) {
            state.pending = { ...attempt, window }
            failure ??= { error: error('persistence', 'Contaxis applied compaction but could not confirm durability') }
          } else state.confirmed = attempt
          const adopted = receipt(adoption, confirmed ? 'confirmed' : 'pending')
          if (ownsBinding()) {
            this.notify(() => binding.policy.onAdopt?.(adopted))
            if (failure) this.fail(binding, { kind: 'adopted-pending', trigger: trigger(mode), error: failure.error, adoption: adopted })
          }
        } else if (checked.kind === 'unknown') {
          state.uncertain = true
          failure ??= { error: error('commit', 'Contaxis could not verify the compaction transaction') }
          this.fail(binding, { kind: 'unknown', trigger: trigger(mode), error: failure.error })
        } else if (failure) {
          if (!signal.aborted && !(failure.error instanceof ManualCompactionError && ['busy', 'cancelled', 'changed'].includes(failure.error.code))) {
            state.failed.set(key, failure)
          }
          this.fail(binding, { kind: 'not-adopted', trigger: trigger(mode), error: failure.error })
        }
      } else if (failure) {
        if (!signal.aborted && failure.error instanceof ManualCompactionRefusal) {
          state.failed.set(key, failure)
        }
        this.fail(binding, { kind: 'not-adopted', trigger: trigger(mode), error: failure.error })
      }
      if (failure) throw failure.error
      return result
    } finally {
      this.running.delete(session)
      this.liveOperations.delete(operation)
    }
  }

  private compactSelectedManual(operation: Operation, signal: AbortSignal, ownsBinding: () => boolean): Promise<CompactionResult | undefined> {
    const { agent, binding, surface, mode } = operation
    const { session, policy } = binding
    if (mode.kind !== 'manual' || !policy.selectManual) return Promise.resolve(undefined)
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const combined = AbortSignal.any([signal, agentSignal])
        let at: number = session.seq
        let changed = false
        const owned: { seq: number; type: string }[] = []
        let proof: SurfaceProof | undefined
        const stop = this.ctx.on('session/event', (subject, event) => {
          if (subject !== session) return
          if (event.seq !== at) changed = true
          else if (event.type === 'command/run' || event.type === 'command/done') owned.push({ seq: event.seq, type: event.type })
          else changed = true
          at = event.seq + 1
        })
        const ownerAdvance = (): OwnedAdvance | undefined =>
          proof && {
            from: proof.through,
            events: owned.filter(({ seq }) => seq >= proof!.through),
          }
        const ownerCurrent = () => proof !== undefined && stillCurrent(proof, session, ownerAdvance())
        const validate = () => {
          if (agentSignal.aborted) throw error('cancelled', 'The manual compaction was cancelled')
          combined.throwIfAborted()
          if (
            !ownsBinding() ||
            this.ctx.get('agents')?.turnBoundaryOf(session).openTurnStartSeq !== null ||
            changed ||
            at !== session.seq ||
            !sameSurface(session, surface) ||
            (proof !== undefined && !ownerCurrent())
          )
            throw error('changed', 'The manual compaction basis changed before commit')
        }
        try {
          validate()
          const selected = await policy.selectManual?.(agent, combined)
          validate()
          if (!selected) {
            operation.from = session.seq
            return undefined
          }
          operation.selectedManual = true
          if (!containsRange(surface.nodes, selected)) throw error('changed', 'The manual compaction selection is stale')
          proof = await this.ctx.get('contaxisHost')?.verify(session, combined)
          if (!proof || proof.through !== session.seq) throw error('changed', 'The manual compaction surface could not be proven')
          const input: EngineInput = {
            agent,
            session,
            trigger: 'manual',
            sourceCommandId: mode.commandId,
            shadowedSeqs: Object.freeze([...selected]),
            surfaceSeqs: proof.nodes,
            contentGeneration: proof.contentGeneration,
            proof,
            messages: engineReplayMessages(session, selected),
            tools: session.requestHeader()?.tools,
            signal: combined,
          }
          operation.input = input
          await policy.prepareManual?.(input, ownerAdvance)
          validate()
          if (!policy.canCommit(input, [], ownerAdvance())) throw error('changed', 'The manual compaction range is no longer eligible')
          const compiled = await policy.compile(input, ownerAdvance)
          validate()
          if (!compiled || !policy.canCommit(input, [], ownerAdvance())) throw error('changed', 'The manual compaction handoff could not be verified')
          const summary = cloneText(compiled.summary)
          const rawOutput = cloneText(compiled.rawOutput)
          if (!summary.some(({ text }) => text.trim()) || !rawOutput.length) throw error('summary', 'The Contaxis policy produced an empty handoff')
          operation.compiled = { summary, rawOutput }
          operation.from = session.seq
          return await commitManualCompaction(this.ctx, input, operation.compiled, validate, (start) => {
            const prior = ownerAdvance()
            const advance: OwnedAdvance = {
              from: input.proof.through,
              events: [...(prior?.events ?? []), { seq: start.seq, type: 'compaction/start', compactionId: start.compactionId }],
            }
            return policy.canCommit(input, [], advance)
          })
        } catch (cause) {
          if (agentSignal.aborted) throw new ManualCompactionError('cancelled', 'The manual compaction was cancelled', { cause })
          if (cause instanceof ManualCompactionRefusal) {
            validate()
            operation.from = session.seq
          }
          throw cause
        } finally {
          stop()
        }
      })
    } catch (cause) {
      throw new ManualCompactionError('busy', 'Manual compaction requires an idle agent', { cause })
    }
  }

  private async confirmDurability(session: Session, adoption: CompactionAdoption, flush: boolean, current = () => true): Promise<boolean> {
    const end = adoption.end
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence || !end || end.data.error) return false
    try {
      if (flush && !(await this.ctx.sessions.flush(session))) return false
      if (!current() || this.ctx.get('sessionPersistence')?.identity !== persistence.identity) return false
      const handle = await persistence.open(session.id, 'read')
      try {
        if (!sameSessionKey(sessionKeyFromHeader(handle.header, handle.inheritedEventCount), sessionKeyFromHeader(session.header, session.inheritedEventCount)))
          return false
        for (const expected of [adoption.start, adoption.summary, adoption.checkpoint, end]) {
          if (!current()) return false
          const { events } = await handle.read(expected.seq, 1)
          if (events.length !== 1 || !isDeepStrictEqual(events[0], expected)) return false
        }
      } finally {
        await handle.close()
      }
      return current() && this.ctx.get('sessionPersistence')?.identity === persistence.identity
    } catch {
      return false
    }
  }

  private async reconcilePending(agent: Agent, binding: Binding, state: TransactionState, signal?: AbortSignal): Promise<CompactionAdoption | undefined> {
    const { session } = binding
    const pending = state.pending
    if (!pending || !pending.adoption.end || pending.adoption.end.data.error || this.reconciling.has(session)) return undefined
    const isCurrent = () => !signal?.aborted && this.bindings.get(agent) === binding && state.pending === pending && this.owns(agent)
    this.reconciling.add(session)
    try {
      const match = await checkCompactionAdoption(session, pending.window).catch(() => ({ kind: 'unknown' }) as const)
      if (match.kind !== 'adopted' || !isDeepStrictEqual(match.adoption, pending.adoption) || !isCurrent()) return undefined
      if (!(await this.confirmDurability(session, match.adoption, true, isCurrent)) || !isCurrent()) return undefined
      state.pending = undefined
      state.confirmed = { adoption: match.adoption, plan: pending.plan }
      this.notify(() => binding.policy.onAdopt?.(receipt(match.adoption, 'confirmed')))
      return match.adoption
    } finally {
      this.reconciling.delete(session)
    }
  }

  /** Resolve a pending durability receipt without starting another transaction. */
  async reconcile(agent: Agent): Promise<EngineAdoption | undefined> {
    agent = originalAgent(agent)
    const binding = this.bindings.get(agent)
    const session = agent.session
    const state = this.transactions.get(session)
    const pending = state?.pending
    if (!binding || !state || !pending || binding.session !== session || this.running.has(session) || this.reconciling.has(session) || !this.owns(agent))
      return undefined
    const adoption = await this.reconcilePending(agent, binding, state)
    return adoption ? receipt(adoption, 'confirmed') : receipt(pending.adoption, 'pending')
  }

  private fail(binding: Binding, failure: EngineFailure): void {
    this.notify(() => binding.policy.onFailure?.(failure))
  }

  private notify(callback: () => void): void {
    try {
      callback()
    } catch {
      this.ctx.logger.warn('A Contaxis compaction receipt callback failed')
    }
  }

  protected override async summarize(
    input: { readonly messages: readonly Message[]; readonly tools?: readonly ToolSchema[] },
    agent: Agent,
    signal?: AbortSignal
  ) {
    const operation = this.running.get(agent.session)
    if (!operation || operation.agent !== agent || !signal) throw error('summary', 'No owned Contaxis compaction operation')
    const { binding, mode, surface } = operation
    const { session } = binding
    let nextSeq: number = session.seq
    let changed = false
    const owned: { seq: number; type: string }[] = []
    let proof: SurfaceProof | undefined
    const stop = this.ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      // Concurrent commands write a handler-free lifecycle even when they lose the
      // maintenance window. Any separately committed effect still invalidates the plan.
      if (event.seq !== nextSeq) changed = true
      else if (event.type === 'command/run' || event.type === 'command/done') owned.push({ seq: event.seq, type: event.type })
      else changed = true
      nextSeq = event.seq + 1
    })
    const ownerAdvance = (): OwnedAdvance | undefined =>
      proof && {
        from: proof.through,
        events: owned.filter(({ seq }) => seq >= proof!.through),
      }
    const ownerCurrent = () => proof !== undefined && stillCurrent(proof, session, ownerAdvance())
    try {
      signal.throwIfAborted()
      if (operation.input || !this.owns(agent) || !sameSurface(session, surface)) throw error('changed', 'The Contaxis operation or surface changed')
      const boundary = operation.hostBoundary
      const startEvent = boundary ? session.eventAt(SessionSeq(boundary.seq)) : undefined
      if (
        !boundary ||
        session.seq !== boundary.seq + 1 ||
        !startEvent ||
        startEvent.type !== 'compaction/start' ||
        startEvent.data.turn !== boundary.turn ||
        startEvent.data.sourceCommandId !== boundary.commandId
      )
        throw error('changed', 'The host compaction start could not be attributed to this operation')
      proof = await this.ctx.get('contaxisHost')?.verify(session, signal)
      if (!proof || proof.through !== session.seq) throw error('changed', 'The Contaxis compaction surface could not be proven')
      const sessionKey = proof.key
      const offloaded = offloadLookup(proof.snapshot)
      const { shadowedSeqs, protectedRegion: blocked } = await matchCompactionRegion(
        session,
        surface,
        input.messages,
        signal,
        mode.kind === 'planned' ? mode.selected : undefined,
        offloaded
      )
      const candidate: EngineInput & { readonly [protectedRegion]?: typeof blocked } = {
        agent,
        session,
        trigger: trigger(mode),
        signal,
        shadowedSeqs: Object.freeze([...shadowedSeqs]),
        surfaceSeqs: proof.nodes,
        contentGeneration: proof.contentGeneration,
        proof,
        messages: Object.freeze([...input.messages]),
        tools: input.tools && Object.freeze([...input.tools]),
        ...(mode.kind === 'manual' && mode.commandId !== undefined && { sourceCommandId: mode.commandId }),
        ...(mode.kind === 'manual' && (blocked.hostContext.length > 0 || blocked.inPlace.length > 0) && { [protectedRegion]: blocked }),
      }
      operation.input = candidate
      const validateOwner = () => {
        signal.throwIfAborted()
        if (
          this.bindings.get(agent) !== binding ||
          !this.owns(agent) ||
          agent.session !== session ||
          !sameSessionKey(sessionKey, sessionKeyFromHeader(session.header, session.inheritedEventCount)) ||
          !sameSurface(session, surface) ||
          changed ||
          session.seq !== nextSeq ||
          !ownerCurrent()
        ) {
          throw error('changed', 'The Contaxis compaction basis changed before commit')
        }
      }
      const validate = () => {
        validateOwner()
        if (!binding.policy.canCommit(candidate, [], ownerAdvance())) throw error('summary', 'The Contaxis policy rejected the selected history')
      }
      if (mode.kind === 'manual' && binding.policy.prepareManual) {
        validateOwner()
        await binding.policy.prepareManual(candidate, ownerAdvance)
      }
      validate()
      const compiled = await binding.policy.compile(candidate, ownerAdvance)
      if (!compiled) throw error('summary', 'The Contaxis policy declined to compile the selected history')
      const summary = cloneText(compiled.summary)
      const rawOutput = cloneText(compiled.rawOutput)
      if (!summary.some(({ text }) => text.trim()) || rawOutput.length === 0) throw error('summary', 'The Contaxis policy produced an empty handoff')
      validate()
      operation.compiled = { summary, rawOutput }
      return { provider: handoffProvider, model: handoffModel, summary, rawOutput }
    } catch (cause) {
      // The parent's recover loop consults its abort signal before invoking any recovery middleware.
      const refused = signal.aborted
        ? signal.reason
        : cause instanceof ManualCompactionError
          ? cause
          : new ManualCompactionError('summary', 'Contaxis failed to compile a local handoff', { cause })
      operation.controller.abort(refused)
      throw refused
    } finally {
      stop()
    }
  }
}

export default ContaxisEngine
