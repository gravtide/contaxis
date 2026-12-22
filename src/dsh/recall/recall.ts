import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type LlmCallConfig, type Message, type ToolSchema, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { historyTransfer } from '../../recovery/evidence'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { formatRecallSpan, inOwnSession, parseRecallInput, readRecallEvent, recallRequest, recallSourceKind } from '../../recovery/recall'
import type { SessionSnapshot } from '../../session/projection'
import { sessionKeyFromHeader } from '../../session/session-log'
import { mergeSourceSpans, sameSessionKey, subtractSourceSpans, type ScopedSourceSpan, type SourceSpan } from '../../session/sources'
import { sameRoute } from '../capacity/capacity-budget'
import {
  assessAutomaticRecallBudget,
  assessRecallBudget,
  measureAutomaticRecallBudget,
  recallTokenDelta,
  resolveRecallBudget,
  type RecallPrice,
} from './recall-budget'
import { inspectRecall } from './automatic-recall-position'
import { measureRecallSystem } from './automatic-recall-system'
import { extendAutomaticRecall, extendRecall, recallDifference, recallMessage, withRecallWrite, type RecallWrite } from './automatic-recall-render'
import { readToolReplacement, replaceToolResults } from '../local/tool-replacement'

function missing(reference: ScopedSourceSpan, reason: string, gaps: readonly SourceSpan[] = [reference.span]) {
  return { kind: 'error' as const, text: `Unavailable ${gaps.map(formatRecallSpan).join(', ')}. ${reason}` }
}

function pendingReference(message: UserMessage, session: Session): ScopedSourceSpan | undefined {
  if (message.source.kind !== recallSourceKind || message.source.form !== 'recall' || message.content.length !== 0) return undefined
  const parsed = recallRequest.safeParse(message.source.reference)
  if (parsed.success && inOwnSession(session, parsed.data)) return parsed.data
}

function queueRecall(agent: Agent, reference: ScopedSourceSpan): void {
  agent.inject(
    createUserMessage({
      source: { kind: recallSourceKind, form: 'recall', reference },
      content: [],
    })
  )
}

/** Describe verified ranges for recent visible replacements without returning source text. */
export async function inspectRecallRanges(ctx: Context, agent: Agent, snapshot: SessionSnapshot): Promise<{ rows: string[]; ranges: number }> {
  if (snapshot.uncertain) return { rows: [], ranges: 0 }
  const { session } = agent
  const generation = session.surface.contentGeneration
  const nodes = snapshot.visible.filter((node) => node.role === 'tool' && node.replaced.length === 1).slice(-3)
  const rows: string[] = []
  let total = 0
  for (const node of nodes) {
    const event = await readRecallEvent(session, node.seq)
    if (event?.type !== 'tool/result') continue
    const source = await readToolReplacement(session, event)
    if (!source) continue
    const original = await readRecallEvent(session, source.originalSeq)
    if (original?.type !== 'tool/result' || original.surfaceOp !== 'append') continue
    const ranges: string[] = []
    for (const [block, content] of original.data.message.content.entries()) {
      if (content.type !== 'text' || !content.text) continue
      const span = { seq: original.seq, block, start: 0, end: Array.from(content.text).length }
      const result = await inspectRecall(ctx, agent, { session: snapshot.key, span })
      if (result.kind !== 'missing') ranges.push('/recall #' + span.seq + ' ' + span.block + ' [' + span.start + ',' + span.end + ')')
      if (ranges.length === 3) break
    }
    if (ranges.length) {
      rows.push('Replacement #' + node.seq + ' from original #' + original.seq + '.\n' + ranges.map((range) => '  ' + range).join('\n'))
      total += ranges.length
    }
  }
  return generation === session.surface.contentGeneration ? { rows, ranges: total } : { rows: [], ranges: 0 }
}

export interface RecallCapacityDemand {
  readonly recallTokens: number
  readonly protectedSeqs: readonly number[]
  /** Release pre-step automatic locks only if hard pressure cannot be resolved with them. */
  readonly releaseAutomatic?: () => boolean
}

export interface AutomaticRecallStep {
  readonly turn: number
  readonly step: number
  readonly input: readonly UserMessage[]
  readonly spans: readonly SourceSpan[]
  /** Declarations captured by DSH before pre-step middleware can change the registry. */
  readonly tools?: readonly ToolSchema[]
  readonly valid: () => boolean
}

interface StagedAutomaticRecall {
  readonly position: AutomaticRecallStep
  readonly session: Session
  readonly selection: Readonly<ModelSelection>
  readonly read: ToolDefinition
  readonly references: readonly ScopedSourceSpan[]
  readonly signal: AbortSignal
  readonly locks: Set<number>
  attempted: boolean
}

interface AutomaticIssue {
  readonly span: SourceSpan
  readonly text: string
  readonly retired?: true
}

function registeredRead(agent: Agent): ToolDefinition | undefined {
  try {
    return agent.ctx.get('tools')?.get('read', agent)
  } catch {
    return undefined
  }
}

function evidencePositions(session: Session): readonly Message[] {
  return session
    .deriveMessages()
    .filter(
      (message) =>
        message.role === 'tool' ||
        (message.role === 'assistant' && message.content.some(({ type }) => type === 'tool-call')) ||
        (message.role === 'user' && message.source.kind === 'compact-checkpoint')
    )
}

function sameSelection(before: ModelSelection, current: Readonly<ModelSelection> | undefined) {
  return sameRoute(before, current) && before.reasoningEffort === current?.reasoningEffort
}

type RecallCapacityPreview = (agent: Agent, recallTokens: number, protectedSeqs: readonly number[], signal: AbortSignal) => Promise<boolean>

/** Install a preset-local recall adapter and return the handler for its Contaxis command branch. */
export function createRecallHandler(
  ctx: Context,
  canManage: (agent: Agent) => boolean,
  options: {
    registerRequest?: (listener: Events['agent/request']) => void
    canFitRecall?: RecallCapacityPreview
    locateHistory?(agent: Agent, span: SourceSpan, signal: AbortSignal): Promise<CommandResult | undefined> | undefined
  } = {}
) {
  const { canFitRecall, locateHistory } = options
  const commands = new WeakMap<Agent, Promise<CommandResult>>()
  const claimed = new WeakMap<Agent, UserMessage[]>()
  const admittedRecalls = new WeakMap<Agent, { position?: { turn: number; step: number; input: readonly UserMessage[] }; references: ScopedSourceSpan[] }>()
  const budgetIssues = new WeakMap<Agent, string>()
  const automatic = new WeakMap<Agent, StagedAutomaticRecall>()
  const automaticIssues = new WeakMap<Agent, { batch: StagedAutomaticRecall; evidence: readonly Message[]; issues: AutomaticIssue[]; refresh: boolean }>()
  const blockedPrices = new WeakMap<Session, Map<string, number>>()
  const protectedView = new WeakMap<
    Agent,
    {
      nodes: ReadonlyMap<number, { current: number; representative?: number }>
      attempt?: { turn: number; step: number; unmapped: number }
      presented: boolean
    }
  >()
  function protect(agent: Agent, originalSeq: number, visibleSeq: number, representative?: number) {
    const protection = protectedView.get(agent)
    const current = protection?.nodes.get(originalSeq)
    if (current?.current === visibleSeq && (representative === undefined || current.representative === representative)) return
    const nodes = new Map(protection?.nodes)
    nodes.set(originalSeq, { current: visibleSeq, representative })
    protectedView.set(agent, { nodes, presented: false })
  }
  let active = true
  ctx.effect(() => () => {
    active = false
  })
  const owns = (agent: Agent) => active && ctx.get('agents')?.get(agent.session.id) === agent && canManage(agent)
  const pending = (agent: Agent) => [
    ...[...agent.inbox.nextStep, ...agent.inbox.nextTurn, ...(claimed.get(agent) ?? [])].flatMap((message) => {
      const reference = pendingReference(message, agent.session)
      return reference ? [reference] : []
    }),
    ...(admittedRecalls.get(agent)?.references ?? []),
  ]

  function currentAutomatic(agent: Agent, batch: StagedAutomaticRecall | undefined): batch is StagedAutomaticRecall {
    try {
      return (
        !!batch &&
        automatic.get(agent) === batch &&
        agent.session === batch.session &&
        owns(agent) &&
        sameSelection(batch.selection, agent.model.current()) &&
        !batch.signal.aborted &&
        registeredRead(agent) === batch.read &&
        batch.position.valid()
      )
    } catch {
      return false
    }
  }

  async function stageAutomatic(agent: Agent, position: AutomaticRecallStep, signal: AbortSignal): Promise<void> {
    if (!canFitRecall || !position.spans.length || signal.aborted || !owns(agent)) return
    const { session } = agent
    const selection = agent.model.current()
    const read = registeredRead(agent)
    if (!selection || !read) return
    const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
    const references = mergeSourceSpans(
      key,
      position.spans.filter((span) => inOwnSession(session, { session: key, span })).map((span) => ({ session: key, span: { ...span } }))
    ).map((span) => ({ session: key, span }))
    if (!references.length) return
    const batch = {
      position: {
        ...position,
        input: [...position.input],
        // ToolStep may supply full definitions. Price only their request schema.
        tools: position.tools?.map(({ name, description, parameters, deferLoading }) => ({
          name,
          description,
          parameters,
          ...(deferLoading === true ? { deferLoading } : {}),
        })),
      },
      session,
      selection: { ...selection },
      read,
      references,
      signal,
      locks: new Set<number>(),
      attempted: false,
    }
    automatic.set(agent, batch)
    const generation = session.surface.contentGeneration
    for (const reference of references) {
      if (!currentAutomatic(agent, batch) || generation !== session.surface.contentGeneration) break
      try {
        const prepared = await inspectRecall(ctx, agent, reference, true)
        if (!currentAutomatic(agent, batch) || generation !== session.surface.contentGeneration) break
        if (prepared.kind === 'missing') continue
        batch.locks.add(reference.span.seq)
        batch.locks.add(prepared.kind === 'visible' ? prepared.seq : prepared.current.seq)
        const representative = prepared.kind === 'visible' ? prepared.representative : prepared.provenance.representativeSeq
        if (representative !== undefined) batch.locks.add(representative)
      } catch (error) {
        ctx.logger.debug('Contaxis could not stage automatic recall for %s', formatRecallSpan(reference.span), error)
      }
    }
    if (generation !== session.surface.contentGeneration && automatic.get(agent) === batch) automatic.delete(agent)
  }

  function manualLockedSeqs(agent: Agent, additional: readonly ScopedSourceSpan[] = []): readonly number[] | undefined {
    if (!owns(agent)) return undefined
    const held = protectedView.get(agent)?.nodes
    const references = [...pending(agent), ...additional]
    if (!held?.size && !references.length) return []
    const snapshot = ctx.get('contaxisHost')?.read(agent.session).snapshot
    if (!snapshot || snapshot.uncertain) return undefined
    const locked = new Set<number>()
    for (const [original, { current, representative }] of held ?? []) {
      if (!snapshot.visible.some(({ seq }) => seq === current)) return undefined
      locked.add(original)
      locked.add(current)
      if (representative !== undefined) locked.add(representative)
    }
    for (const reference of references) {
      if (!sameSessionKey(reference.session, snapshot.key)) return undefined
      const original = reference.span.seq
      const matches = snapshot.visible.filter((node) => node.role === 'tool' && (node.seq === original || node.sources.includes(original)))
      if (matches.length !== 1) return undefined
      locked.add(original)
      locked.add(matches[0].seq)
    }
    return [...locked]
  }

  function lockedSeqs(agent: Agent): readonly number[] | undefined {
    const manual = manualLockedSeqs(agent)
    const staged = automatic.get(agent)
    return manual && currentAutomatic(agent, staged) ? [...new Set([...manual, ...staged.locks])] : manual
  }

  function demand(agent: Agent, recallTokens: number, manual: readonly number[]): RecallCapacityDemand {
    const staged = automatic.get(agent)
    if (!currentAutomatic(agent, staged) || !staged.locks.size) return { recallTokens, protectedSeqs: manual }
    return {
      recallTokens,
      protectedSeqs: [...new Set([...manual, ...staged.locks])],
      releaseAutomatic() {
        if (automatic.get(agent) !== staged || !staged.locks.size) return false
        staged.locks.clear()
        return true
      },
    }
  }

  async function recallPlan(agent: Agent, signal: AbortSignal): Promise<RecallCapacityDemand | undefined> {
    const protectedSeqs = manualLockedSeqs(agent)
    if (!protectedSeqs || signal.aborted) return undefined
    const batch = admittedRecalls.get(agent)
    if (!batch?.position) return demand(agent, 0, protectedSeqs)
    const generation = agent.session.surface.contentGeneration
    const prices = new Map<number, RecallPrice>()
    const representatives = new Set<number>()
    for (const reference of batch.references) {
      const prepared = await inspectRecall(ctx, agent, reference)
      if (prepared.kind === 'missing') return undefined
      if (prepared.kind !== 'replace') continue
      const remaining = subtractSourceSpans(reference, prepared.visible)
      if (!remaining?.length) return undefined
      const previous = prices.get(prepared.current.seq)
      const after = await recallMessage({ ...prepared, message: previous?.after ?? prepared.message }, remaining)
      if (!after) return undefined
      prices.set(prepared.current.seq, { before: prepared.message, after })
      if (prepared.provenance.representativeSeq !== undefined) representatives.add(prepared.provenance.representativeSeq)
    }
    if (
      !owns(agent) ||
      signal.aborted ||
      admittedRecalls.get(agent) !== batch ||
      generation !== agent.session.surface.contentGeneration ||
      !isDeepStrictEqual(protectedSeqs, manualLockedSeqs(agent))
    )
      return undefined
    const recallTokens = recallTokenDelta(agent, [...prices.values()])
    if (recallTokens !== undefined) return demand(agent, recallTokens, [...new Set([...protectedSeqs, ...representatives])])
  }

  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (!pendingReference(message, agent.session)) return
    const messages = claimed.get(agent)
    if (messages) messages.push(message)
    else claimed.set(agent, [message])
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || agent.status !== 'idle') return
    claimed.delete(agent)
    automatic.delete(agent)
    const batch = admittedRecalls.get(agent)
    admittedRecalls.delete(agent)
    if (!batch || batch.position || !owns(agent)) return
    // The old turn has stopped draining nextStep. Inject now without starting a turn.
    for (const reference of batch.references) {
      try {
        queueRecall(agent, reference)
      } catch (error) {
        ctx.logger.debug('Contaxis could not requeue recall for %s', formatRecallSpan(reference.span), error)
      }
    }
  })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const guarded = protectedView.get(agent)
    const attempt = guarded?.attempt
    if (!guarded || !attempt || frame.type !== 'end' || frame.outcome.kind !== 'committed' || frame.outcome.eventType !== 'assistant/message') return
    queueMicrotask(() => {
      if (protectedView.get(agent) !== guarded || guarded.attempt !== attempt) return
      const view = ctx.get('contaxisHost')?.read(agent.session)
      if (
        view?.latest?.outcome === 'returned' &&
        view.latest.turn === attempt.turn &&
        view.latest.step === attempt.step &&
        view.unmapped === attempt.unmapped &&
        view.snapshot &&
        !view.snapshot.uncertain &&
        [...guarded.nodes.values()].every(({ current }) => view.presented.has(current) && view.snapshot?.visible.some((node) => node.seq === current))
      ) {
        guarded.presented = true
      }
    })
  })
  ctx.on('session/event', (session, event) => {
    if (
      event.type !== 'turn/start' &&
      event.type !== 'turn/end' &&
      event.type !== 'step/end' &&
      event.type !== 'agent-preset/selected' &&
      event.type !== 'model/selection' &&
      event.type !== 'tool/result'
    )
      return
    const agent = ctx.get('agents')?.get(session.id)
    if (agent?.session !== session) return
    if (event.type === 'turn/start' || event.type === 'agent-preset/selected' || event.type === 'model/selection') {
      automatic.delete(agent)
      automaticIssues.delete(agent)
      return
    }
    if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const issue = automaticIssues.get(agent)
      const transfer = issue && historyTransfer.safeParse(event.data.meta).data
      if (transfer && issue.issues.some(({ span, retired }) => retired && span.seq === transfer.returned.seq && span.block === transfer.returned.block))
        issue.refresh = true
    }
    if (event.type !== 'turn/end' && event.type !== 'step/end') return
    const staged = automatic.get(agent)
    if (staged?.position.turn === event.data.turn && (event.type === 'turn/end' || staged.position.step === event.data.step)) automatic.delete(agent)
    if (event.type !== 'turn/end') return
    const finished = event.data.reason.kind === 'completed' || event.data.reason.kind === 'max-tokens'
    if (!finished && automaticIssues.get(agent)?.batch.position.turn === event.data.turn) automaticIssues.delete(agent)
    const batch = admittedRecalls.get(agent)
    if (batch && (!batch.position || batch.position.turn === event.data.turn)) {
      // The claimed recalls may have been the only input to the proposed step.
      // Carry a normally closed batch in memory until the driver starts another turn or becomes idle.
      if (finished && owns(agent)) batch.position = undefined
      else admittedRecalls.delete(agent)
    }
    const guarded = protectedView.get(agent)
    if (guarded?.attempt?.turn !== event.data.turn) return
    if (guarded.presented && finished) {
      protectedView.delete(agent)
    } else {
      guarded.attempt = undefined
      guarded.presented = false
    }
  })
  ctx.on('agent/pre-step', async ({ agent, messages, signal, turn, step }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const admitted = decision.messages.filter((message) => message.source.kind !== recallSourceKind)
    const previous = admittedRecalls.get(agent)
    if (owns(agent) && !signal.aborted) {
      const references = decision.messages.flatMap((message) => {
        const reference = pendingReference(message, agent.session)
        return reference && messages.some(({ id }) => id === message.id) ? [reference] : []
      })
      if (previous && !previous.position) references.push(...previous.references)
      if (references.length) {
        const session = sessionKeyFromHeader(agent.session.header, agent.session.inheritedEventCount)
        const merged = mergeSourceSpans(session, references).map((span) => ({ session, span }))
        admittedRecalls.set(agent, { position: { turn, step, input: admitted }, references: merged })
      }
    } else if (previous && !previous.position) {
      admittedRecalls.delete(agent)
    }
    claimed.delete(agent)
    return admitted.length === decision.messages.length ? decision : { ...decision, messages: admitted }
  })
  async function retiredIssue(agent: Agent, reference: ScopedSourceSpan, reason: string, signal: AbortSignal): Promise<AutomaticIssue | undefined> {
    const { span } = reference
    const location = await locateHistory?.(agent, span, signal)
    // A genuine visible transfer already satisfies the location check. Its presentation
    // remains owned by the history tool's verified receipt.
    if (location?.kind === 'success') return
    return { span, retired: true, text: location?.text ?? missing(reference, reason).text }
  }

  function automaticIssue(agent: Agent) {
    const issue = automaticIssues.get(agent)
    if (!issue) return undefined
    try {
      if (
        issue.batch.session === agent.session &&
        sameSelection(issue.batch.selection, agent.model.current()) &&
        !issue.batch.signal.aborted &&
        registeredRead(agent) === issue.batch.read
      ) {
        const visible = new Set(evidencePositions(agent.session))
        if (issue.evidence.every((message) => visible.has(message))) return issue
      }
    } catch {
      // Revoked or ambiguous tool access invalidates the displayed locator.
    }
  }

  async function refreshRetiredIssues(agent: Agent, signal: AbortSignal) {
    const issue = automaticIssue(agent)
    if (!issue?.refresh || !locateHistory) return
    const revision = agent.session.seq
    const refreshed: AutomaticIssue[] = []
    for (const row of issue.issues) {
      if (signal.aborted || !owns(agent)) return
      const location = row.retired ? await locateHistory(agent, row.span, signal) : undefined
      if (location?.kind !== 'success') refreshed.push(location?.text ? { ...row, text: location.text } : row)
    }
    if (!signal.aborted && owns(agent) && automaticIssue(agent) === issue && revision === agent.session.seq) {
      automaticIssues.set(agent, { ...issue, issues: refreshed, refresh: false })
    }
  }

  // Request preparation precedes user admission and request freezing. Only the
  // matching entered step may write. A later cancellation still leaves its adopted log events.
  const onRequest: Events['agent/request'] = async ({ agent, signal, turn, step }, next) => {
    const config = await next()
    const admitted = admittedRecalls.get(agent)
    const position = admitted?.position
    const consumesBatch = position?.turn === turn && position.step === step
    const staged = automatic.get(agent)
    const matches = !staged?.attempted && staged?.position.turn === turn && staged.position.step === step && staged.signal === signal
    if (!owns(agent) || signal.aborted) {
      if (consumesBatch) admittedRecalls.delete(agent)
      if (matches) automatic.delete(agent)
      return config
    }
    if (matches) {
      staged.attempted = true
      automaticIssues.delete(agent)
    }
    if (matches || consumesBatch) {
      if (consumesBatch) budgetIssues.delete(agent)
      try {
        await applyBatch(agent, config, signal, consumesBatch ? admitted : undefined, matches && currentAutomatic(agent, staged) ? staged : undefined)
      } catch (error) {
        ctx.logger.debug('Contaxis could not apply the recall batch', error)
      } finally {
        if (consumesBatch && admittedRecalls.get(agent) === admitted) admittedRecalls.delete(agent)
      }
    }
    try {
      await refreshRetiredIssues(agent, signal)
    } catch (error) {
      ctx.logger.debug('Contaxis could not recheck the historical transfer', error)
    }
    const guarded = protectedView.get(agent)
    if (guarded) guarded.attempt = { turn, step, unmapped: ctx.get('contaxisHost')?.read(agent.session).unmapped ?? 0 }
    return config
  }
  if (options.registerRequest) options.registerRequest(onRequest)
  else ctx.on('agent/request', onRequest)

  async function applyBatch(
    agent: Agent,
    config: LlmCallConfig,
    signal: AbortSignal,
    manual: ReturnType<typeof admittedRecalls.get>,
    staged: StagedAutomaticRecall | undefined
  ) {
    const { session } = agent
    const meter = agent.ctx.get('tokenMeter')
    const generation = session.surface.contentGeneration
    const selection = agent.model.current()
    if (!meter || !selection || !sameSelection(config, selection)) return
    const current = () =>
      !signal.aborted &&
      owns(agent) &&
      agent.session === session &&
      sameSelection(config, agent.model.current()) &&
      generation === session.surface.contentGeneration
    const autoCurrent = () => current() && currentAutomatic(agent, staged)
    const tools = staged?.position.tools
    const estimateSystem = () => (staged ? measureRecallSystem(agent, signal) : undefined)
    let route = await resolveRecallBudget(agent, signal, config)
    if (!current()) return
    const manualWrites = new Map<number, RecallWrite>()
    for (const reference of manual?.references ?? []) {
      if (!current()) return
      const prepared = await inspectRecall(ctx, agent, reference)
      if (!current()) return
      if (prepared.kind === 'missing') {
        ctx.logger.debug(missing(reference, prepared.reason, prepared.gaps).text)
      } else if (prepared.kind === 'visible') {
        protect(agent, reference.span.seq, prepared.seq, prepared.representative)
      } else {
        const prior = manualWrites.get(prepared.current.seq)
        const ranges = recallDifference(reference, prepared, prior)
        const write = ranges?.length ? await extendRecall(agent, prepared, ranges, prior) : undefined
        if (!write || !current()) continue
        const changes = withRecallWrite(manualWrites, write)
        const assessment = assessRecallBudget(agent, route, [...changes.values()], manual?.position?.input, tools, estimateSystem())
        if (assessment.kind === 'fits') manualWrites.set(prepared.current.seq, write)
        else budgetIssues.set(agent, missing(reference, assessment.reason).text)
      }
    }

    const writes = new Map(manualWrites)
    const issues: AutomaticIssue[] = []
    const optionalAdditions: ScopedSourceSpan[] = []
    const base = staged && autoCurrent() && route ? await measureAutomaticRecallBudget(agent, signal, route, staged.position.input, tools) : undefined
    const prices = blockedPrices.get(session) ?? new Map<string, number>()
    for (const reference of staged?.references ?? []) {
      if (!autoCurrent()) break
      try {
        const { span } = reference
        const prepared = await inspectRecall(ctx, agent, reference, true)
        if (!autoCurrent()) break
        if (prepared.kind === 'missing') {
          const issue = prepared.retired
            ? await retiredIssue(agent, reference, prepared.reason, signal)
            : { span, text: missing(reference, prepared.reason, prepared.gaps).text }
          if (issue) issues.push(issue)
          continue
        }
        if (prepared.kind !== 'replace') continue
        const prior = writes.get(prepared.current.seq)
        const remaining = recallDifference(reference, prepared, prior)
        if (!remaining?.length) continue
        const gap = await extendAutomaticRecall(agent, prepared, remaining, writes, base, prices, autoCurrent)
        if (gap) issues.push({ span, text: missing(reference, gap.reason, gap.gaps).text })
        if (writes.get(prepared.current.seq) !== prior) optionalAdditions.push(...remaining.map((span) => ({ session: reference.session, span })))
      } catch (error) {
        ctx.logger.debug('Contaxis could not verify automatic recall for %s', formatRecallSpan(reference.span), error)
      }
    }

    if (prices.size) blockedPrices.set(session, prices)
    if (!current()) return
    const commit = (planned: ReadonlyMap<number, RecallWrite>) => {
      const entries = [...planned.values()]
      if (!entries.every((entry) => agent.ctx.get('tools')?.get(entry.tool.name, agent) === entry.tool)) return false
      const adopted = replaceToolResults(
        session,
        meter,
        entries.map(({ prepared, after, added }) => ({
          current: prepared.current,
          content: after.content,
          expectedGeneration: generation,
          originalSeq: prepared.original.event.seq,
          representativeSeq: prepared.provenance.representativeSeq,
          retained: [...prepared.provenance.retained, ...added],
        }))
      )
      if (!adopted) return false
      for (const [index, result] of adopted.entries()) {
        const { originalSeq, representativeSeq } = entries[index].prepared.provenance
        protect(agent, originalSeq, result.seq, representativeSeq)
      }
      return true
    }
    let priced = true
    if (staged && autoCurrent() && optionalAdditions.length) {
      // The provider's window or active tool declarations can change during source reads.
      route = await resolveRecallBudget(agent, signal, config)
      const latest = route && (await measureAutomaticRecallBudget(agent, signal, route, staged.position.input, tools))
      const tokens = recallTokenDelta(agent, [...writes.values()])
      if (!current()) return
      const assessment = assessAutomaticRecallBudget(latest?.measurement.logRevision === session.seq ? latest : undefined, tokens)
      priced = assessment.kind === 'fits'
      if (assessment.kind !== 'fits') {
        for (const reference of optionalAdditions) issues.push({ span: reference.span, text: missing(reference, assessment.reason).text })
      }
    }

    const allowAutomatic = staged && autoCurrent()
    if (!allowAutomatic || !priced || !commit(writes)) {
      if (allowAutomatic && priced) {
        for (const reference of optionalAdditions) {
          issues.push({ span: reference.span, text: missing(reference, 'The tool position changed before the combined replacement.').text })
        }
      }
      const assessment = assessRecallBudget(agent, route, [...manualWrites.values()], manual?.position?.input, tools, estimateSystem())
      if (manual && current() && manualWrites.size > 0) {
        if (assessment.kind === 'fits') commit(manualWrites)
        else budgetIssues.set(agent, missing(manual.references[0], assessment.reason).text)
      }
    }
    if (staged && currentAutomatic(agent, staged) && issues.length) {
      automaticIssues.set(agent, { batch: staged, evidence: evidencePositions(session), issues, refresh: false })
    }
  }

  const handler = ({ agent, rawInput, signal }: Pick<CommandInvocation, 'agent' | 'rawInput' | 'signal'>): Promise<CommandResult> => {
    const span = parseRecallInput(rawInput)
    if (!span) return Promise.resolve({ kind: 'error', text: 'Use /recall #18 0 [6,15). Run /probe to see recallable ranges.' })
    const { session } = agent
    const reference = { session: sessionKeyFromHeader(session.header, session.inheritedEventCount), span }
    const run = async (): Promise<CommandResult> => {
      if (!owns(agent) || signal.aborted) return missing(reference, 'Recall is no longer active.')
      const prepared = await inspectRecall(ctx, agent, reference)
      if (!owns(agent) || signal.aborted) return missing(reference, 'Recall is no longer active.')
      if (prepared.kind === 'missing') {
        if (prepared.retired && locateHistory) {
          const result = await locateHistory(agent, span, signal)
          if (!owns(agent) || signal.aborted) return missing(reference, 'Recall is no longer active.')
          if (result) return result
        }
        return missing(reference, prepared.reason, prepared.gaps)
      }
      if (prepared.kind === 'visible') {
        protect(agent, span.seq, prepared.seq)
        const receipt = prepared.presented ? ' Presentation was confirmed.' : ' Presentation is unconfirmed.'
        return { kind: 'success', text: `Already visible ${formatRecallSpan(span)}.${receipt}` }
      }
      const queued = pending(agent)
      const uncovered = subtractSourceSpans(reference, [...prepared.visible, ...queued]) ?? []
      if (uncovered.length === 0) return { kind: 'success', text: `Pending recall for ${formatRecallSpan(span)}.` }
      const budget = await resolveRecallBudget(agent, signal)
      const prices: RecallPrice[] = []
      for (const span of mergeSourceSpans(reference.session, queued)) {
        const queuedRange = { session: reference.session, span }
        const existing = await inspectRecall(ctx, agent, queuedRange)
        if (existing.kind !== 'replace') continue
        const ranges = subtractSourceSpans(queuedRange, existing.visible)
        const after = ranges?.length ? await recallMessage(existing, ranges) : undefined
        if (after) prices.push({ before: existing.message, after })
      }
      const after = await recallMessage(prepared, uncovered)
      if (!owns(agent) || signal.aborted) return missing(reference, 'Recall is no longer active.')
      if (!after || prepared.generation !== session.surface.contentGeneration || !isDeepStrictEqual(queued, pending(agent))) {
        return missing(reference, 'The source view or queued recalls changed during verification. Retry the recall.', uncovered)
      }
      const assessment = assessRecallBudget(agent, budget, [...prices, { before: prepared.message, after }])
      let deferred = false
      if (assessment.kind !== 'fits') {
        const protectedSeqs = assessment.kind === 'over-budget' && canFitRecall ? manualLockedSeqs(agent, [reference]) : undefined
        if (assessment.kind === 'over-budget' && canFitRecall && protectedSeqs) {
          const representative = prepared.provenance.representativeSeq
          const locks = representative === undefined ? protectedSeqs : [...new Set([...protectedSeqs, representative])]
          deferred = await canFitRecall(agent, assessment.recallTokens, locks, signal)
          if (
            !owns(agent) ||
            signal.aborted ||
            prepared.generation !== session.surface.contentGeneration ||
            !isDeepStrictEqual(queued, pending(agent)) ||
            !isDeepStrictEqual(protectedSeqs, manualLockedSeqs(agent, [reference]))
          ) {
            return missing(reference, 'The source view or queued recalls changed during verification. Retry the recall.', uncovered)
          }
        }
        if (!deferred) {
          const result = missing(reference, assessment.reason, uncovered)
          budgetIssues.set(agent, result.text)
          return result
        }
      }
      budgetIssues.delete(agent)
      for (const span of uncovered) {
        queueRecall(agent, { session: reference.session, span })
      }
      const text = 'Queued recall for ' + uncovered.map(formatRecallSpan).join(', ') + '.'
      return { kind: 'success', text: deferred ? text + ' Delivery depends on safe capacity recovery in the next admitted request.' : text }
    }
    const command = (commands.get(agent) ?? Promise.resolve()).then(run, run).catch(() => missing(reference, 'The recall could not be queued.'))
    commands.set(agent, command)
    void command.then(() => {
      if (commands.get(agent) === command) commands.delete(agent)
    })
    return command
  }
  return Object.assign(handler, {
    stageAutomatic,
    lockedSeqs: (agent: Agent) => lockedSeqs(agent),
    recallPlan,
    lastIssue(agent: Agent): string | undefined {
      if (!owns(agent)) return undefined
      const issue = automaticIssue(agent)
      const automaticText =
        issue && !issue.refresh
          ? issue.issues
              .slice(0, 3)
              .map(({ text }) => text)
              .join(' ')
          : undefined
      return [budgetIssues.get(agent), automaticText].filter(Boolean).join(' ') || undefined
    },
    protects: (agent: Agent): boolean => {
      const staged = automatic.get(agent)
      return owns(agent) && (protectedView.has(agent) || pending(agent).length > 0 || (currentAutomatic(agent, staged) && staged.locks.size > 0))
    },
  })
}
