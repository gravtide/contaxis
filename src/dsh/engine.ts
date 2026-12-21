import { Context, symbols } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import { ManualCompactionError, type CompactionResult } from '@deepseek-ai/dsh-compaction'
import { BasicCompactionEngine, type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Message, TextBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { sessionKeyFromHeader } from '../session/session-log'
import { sameSessionKey } from '../session/sources'
import type { CompactionPlan, EngineAdoption, EngineFailure, EngineInput, EnginePolicy } from './engine-policy'
import { checkCompactionAdoption, type CompactionAdoption } from './engine-receipt'
import { captureSurface, containsRange, matchCompactionRegion, sameSurface, type CompactionSurface } from './engine-selection'

export type { CompactionPlan, EngineAdoption, EngineFailure, EngineInput, EnginePolicy, LocalSummary } from './engine-policy'
export { readCompactionAdoption } from './engine-receipt'

interface Binding {
  readonly session: Session
  readonly policy: EnginePolicy
}

interface TransactionState {
  failedSurface?: string
  readonly failed: Set<string>
  pending?: { readonly adoption: CompactionAdoption; readonly window: Window; retried: boolean }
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
  readonly from: number
  input?: EngineInput
}

function error(code: 'busy' | 'changed' | 'summary' | 'commit' | 'persistence', message: string): ManualCompactionError {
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

/** Local-only summarization over the host's own metered replacement transaction. */
export class ContaxisEngine extends BasicCompactionEngine {
  private readonly engineIdentity = Symbol('ContaxisEngine')
  private readonly bindings = new WeakMap<Agent, Binding>()
  private readonly transactions = new WeakMap<Session, TransactionState>()
  private readonly running = new WeakMap<Session, Operation>()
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
      state = { failed: new Set() }
      this.transactions.set(session, state)
    }
    if (state.pending || state.uncertain) throw error('commit', 'An earlier Contaxis compaction still needs reconciliation')
    if (this.running.has(session)) throw error('busy', 'A Contaxis compaction is already active')
    const key = JSON.stringify([trigger(mode), mode.kind === 'planned' && mode.plan.basis, mode.kind === 'planned' && mode.selected])
    const failedSurface = JSON.stringify([surface.contentGeneration, surface.nodes.at(-1)])
    if (state.failedSurface !== failedSurface) {
      state.failedSurface = failedSurface
      state.failed.clear()
    }
    if (state.failed.has(key)) throw error('summary', 'The same Contaxis compaction basis already failed')

    const operation: Operation = { binding, agent, mode, surface, controller: new AbortController(), from: session.seq }
    const operationSignal = AbortSignal.any([signal, operation.controller.signal])
    this.running.set(session, operation)
    this.liveOperations.add(operation)
    let result: CompactionResult | null = null
    let failure: { error: unknown } | undefined
    try {
      try {
        result =
          mode.kind === 'manual'
            ? await super.compactNow(agent, operationSignal, mode.commandId)
            : await super.compactRegion(mode.selected[0], mode.selected.at(-1)!, agent, operationSignal)
      } catch (error) {
        failure = { error }
      }
      const window: Window = {
        from: operation.from,
        to: session.seq,
        generation: surface.contentGeneration,
        manual: mode.kind === 'manual',
        ...(mode.kind === 'manual' && { sourceCommandId: mode.commandId }),
        selected: operation.input?.shadowedSeqs,
        result: result ?? undefined,
      }
      if (result !== null || session.seq !== operation.from) {
        const checked = await checkCompactionAdoption(session, window).catch(() => ({ kind: 'unknown' }) as const)
        if (checked.kind === 'adopted') {
          const { adoption } = checked
          const confirmed = !failure && (await this.confirmDurability(session, adoption, mode.kind === 'planned'))
          if (!confirmed) {
            state.pending = { adoption, window, retried: false }
            failure ??= { error: error('persistence', 'Contaxis applied compaction but could not confirm durability') }
          }
          const adopted = receipt(adoption, confirmed ? 'confirmed' : 'pending')
          this.notify(() => binding.policy.onAdopt?.(adopted))
          if (failure) this.fail(binding, { kind: 'adopted-pending', trigger: trigger(mode), error: failure.error, adoption: adopted })
        } else if (checked.kind === 'unknown') {
          state.uncertain = true
          failure ??= { error: error('commit', 'Contaxis could not verify the compaction transaction') }
          this.fail(binding, { kind: 'unknown', trigger: trigger(mode), error: failure.error })
        } else if (failure) {
          if (!signal.aborted && !(failure.error instanceof ManualCompactionError && ['busy', 'cancelled', 'changed'].includes(failure.error.code))) {
            state.failed.add(key)
          }
          this.fail(binding, { kind: 'not-adopted', trigger: trigger(mode), error: failure.error })
        }
      } else if (failure) {
        this.fail(binding, { kind: 'not-adopted', trigger: trigger(mode), error: failure.error })
      }
      if (failure) throw failure.error
      return result
    } finally {
      this.running.delete(session)
      this.liveOperations.delete(operation)
    }
  }

  private async confirmDurability(session: Session, adoption: CompactionAdoption, flush: boolean): Promise<boolean> {
    const end = adoption.end
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence || !end || end.data.error) return false
    try {
      if (flush && !(await this.ctx.sessions.flush(session))) return false
      if (this.ctx.get('sessionPersistence')?.identity !== persistence.identity) return false
      const handle = await persistence.open(session.id, 'read')
      try {
        if (!sameSessionKey(sessionKeyFromHeader(handle.header, handle.inheritedEventCount), sessionKeyFromHeader(session.header, session.inheritedEventCount)))
          return false
        for (const expected of [adoption.start, adoption.summary, adoption.checkpoint, end]) {
          const { events } = await handle.read(expected.seq, 1)
          if (events.length !== 1 || !isDeepStrictEqual(events[0], expected)) return false
        }
      } finally {
        await handle.close()
      }
      return this.ctx.get('sessionPersistence')?.identity === persistence.identity
    } catch {
      return false
    }
  }

  /** Retry only the durability check, once, without starting another transaction. */
  async reconcile(agent: Agent): Promise<EngineAdoption | undefined> {
    agent = originalAgent(agent)
    const binding = this.bindings.get(agent)
    const session = agent.session
    const state = this.transactions.get(session)
    const pending = state?.pending
    if (!binding || !state || !pending || binding.session !== session || this.running.has(session) || !this.owns(agent)) return undefined
    if (pending.retried || !pending.adoption.end || pending.adoption.end.data.error) return receipt(pending.adoption, 'pending')
    pending.retried = true
    const match = await checkCompactionAdoption(session, pending.window).catch(() => ({ kind: 'unknown' }) as const)
    if (match.kind !== 'adopted' || !this.owns(agent) || !(await this.confirmDurability(session, match.adoption, true)))
      return receipt(pending.adoption, 'pending')
    state.pending = undefined
    return receipt(match.adoption, 'confirmed')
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
    const stop = this.ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      // Concurrent commands write a handler-free lifecycle even when they lose the
      // maintenance window. Any separately committed effect still invalidates the plan.
      if (event.seq !== nextSeq || (event.type !== 'command/run' && event.type !== 'command/done')) changed = true
      nextSeq = event.seq + 1
    })
    try {
      signal.throwIfAborted()
      if (operation.input || !this.owns(agent) || !sameSurface(session, surface)) throw error('changed', 'The Contaxis operation or surface changed')
      const sessionKey = sessionKeyFromHeader(session.header, session.inheritedEventCount)
      const shadowedSeqs = await matchCompactionRegion(session, surface, input.messages, signal, mode.kind === 'planned' ? mode.selected : undefined)
      const candidate: EngineInput = {
        agent,
        session,
        trigger: trigger(mode),
        signal,
        shadowedSeqs: Object.freeze([...shadowedSeqs]),
        surfaceSeqs: Object.freeze([...surface.nodes]),
        contentGeneration: surface.contentGeneration,
        messages: Object.freeze([...input.messages]),
        tools: input.tools && Object.freeze([...input.tools]),
        ...(mode.kind === 'manual' && mode.commandId !== undefined && { sourceCommandId: mode.commandId }),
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
          session.seq !== nextSeq
        ) {
          throw error('changed', 'The Contaxis compaction basis changed before commit')
        }
      }
      const validate = () => {
        validateOwner()
        if (!binding.policy.canCommit(candidate)) throw error('summary', 'The Contaxis policy rejected the selected history')
      }
      if (mode.kind === 'manual' && binding.policy.prepareManual) {
        validateOwner()
        await binding.policy.prepareManual(candidate)
      }
      validate()
      const compiled = await binding.policy.compile(candidate)
      if (!compiled) throw error('summary', 'The Contaxis policy declined to compile the selected history')
      const summary = cloneText(compiled.summary)
      const rawOutput = cloneText(compiled.rawOutput)
      if (!summary.some(({ text }) => text.trim()) || rawOutput.length === 0) throw error('summary', 'The Contaxis policy produced an empty handoff')
      validate()
      return { provider: 'local', model: 'contaxis-handoff', summary, rawOutput }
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
