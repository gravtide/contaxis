import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type LlmCallConfig, type ToolResultMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import {
  formatRecallSpan,
  inOwnSession,
  parseRecallInput,
  readOriginalCall,
  readRecallEvent,
  readRecallOriginal,
  recallRequest,
  recallSourceKind,
  validVisibleSpan,
} from '../recovery/recall'
import type { SessionSnapshot } from '../session/projection'
import { sessionKeyFromHeader } from '../session/session-log'
import { mergeSourceSpans, sameSessionKey, subtractSourceSpans, type ScopedSourceSpan, type SourceSpan } from '../session/sources'
import { assessRecallBudget, recallTokenDelta, resolveRecallBudget, type RecallPrice } from './recall-budget'
import { readToolReplacement, replaceToolResult, type ToolReplacementSource } from './tool-replacement'

type ToolResult = SessionEvent<'tool/result'>
type Original = NonNullable<Awaited<ReturnType<typeof readRecallOriginal>>>

type Inspection =
  | { kind: 'visible'; seq: number; presented: boolean; representative?: number }
  | { kind: 'missing'; reason: string; gaps?: readonly SourceSpan[]; retired?: boolean }
  | {
      kind: 'replace'
      generation: number
      original: Original
      current: ToolResult
      message: ToolResultMessage
      visible: ScopedSourceSpan[]
      provenance: ToolReplacementSource
    }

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

/** Walk only replacements with Contaxis provenance for the same tool result. */
async function findReplacementSource(session: Session, current: ToolResult, seq: number): Promise<ToolReplacementSource | undefined> {
  let event = current
  let latest: ToolReplacementSource | undefined
  while (event.seq > seq && event.surfaceOp !== 'append') {
    const { startSeq, endSeq } = event.surfaceOp
    if (
      startSeq !== endSeq ||
      startSeq < seq ||
      startSeq >= event.seq ||
      !event.sourceEventSeqs?.includes(startSeq) ||
      event.data.message.id !== current.data.message.id ||
      event.data.message.toolCallId !== current.data.message.toolCallId ||
      event.data.message.isError !== false ||
      event.data.turn !== current.data.turn ||
      event.data.step !== current.data.step
    )
      return undefined

    const source = await readToolReplacement(session, event)
    if (source?.originalSeq !== seq) return undefined
    latest ??= source
    if (startSeq === seq) return latest
    const previous = await readRecallEvent(session, startSeq)
    if (previous?.type !== 'tool/result') return undefined
    event = previous
  }
}

async function inspect(ctx: Context, agent: Agent, reference: ScopedSourceSpan): Promise<Inspection> {
  const { session } = agent
  const { span } = reference
  const view = ctx.get('contaxisHost')?.read(session)
  const snapshot = view?.snapshot
  if (!snapshot || snapshot.uncertain || !inOwnSession(session, reference) || !sameSessionKey(snapshot.key, reference.session)) {
    return { kind: 'missing', reason: 'The current session does not have a verified source view.' }
  }
  const { contentGeneration: generation } = session.surface
  const nodes = snapshot.visible.filter(({ empty }) => !empty)
  const messages = session.deriveMessages()
  const originalIndex = nodes.findIndex(({ seq }) => seq === span.seq)
  if (originalIndex >= 0) {
    const node = nodes[originalIndex]
    const message = messages[originalIndex]
    const block = message?.content[span.block]
    if (
      node.replaced.length === 0 &&
      message?.role === 'tool' &&
      message.id === node.messageId &&
      message.isError === false &&
      message.toolCallId === message.source.callId &&
      block?.type === 'text' &&
      validVisibleSpan(block.text, reference) &&
      (await readOriginalCall(session, node.seq, node.sources, message.toolCallId))
    ) {
      if (generation === session.surface.contentGeneration) {
        const receipt = view?.presented.get(span.seq)
        const remains = subtractSourceSpans(reference, receipt?.original.map(({ span }) => ({ session: reference.session, span })) ?? [])
        return { kind: 'visible', seq: span.seq, presented: remains?.length === 0 }
      }
      return { kind: 'missing', reason: 'The source view changed during verification. Retry the recall.' }
    }
    return { kind: 'missing', reason: 'The requested range is not an original tool-result text span.' }
  }

  const index = nodes.findIndex((node) => node.role === 'tool' && node.replaced.length === 1 && node.sources.includes(span.seq))
  if (index < 0) {
    const original = await readRecallOriginal(session, reference)
    return {
      kind: 'missing',
      retired: Boolean(original),
      reason: original
        ? 'The original is in the log, but there is no verified replacement position for it in the model view.'
        : 'The exact original tool result could not be verified in this session log.',
    }
  }
  const message = messages[index]
  const current = await readRecallEvent(session, nodes[index].seq)
  const provenance = current?.type === 'tool/result' ? await findReplacementSource(session, current, span.seq) : undefined
  if (message.role !== 'tool' || current?.type !== 'tool/result' || current.data.message !== message || !provenance) {
    return { kind: 'missing', reason: 'The visible replacement does not have a verified pruning history for this result.' }
  }
  const callIndex = messages.findIndex(
    (candidate) => candidate.role === 'assistant' && candidate.content.some((block) => block.type === 'tool-call' && block.id === message.toolCallId)
  )
  const assistant = callIndex >= 0 && callIndex < index ? await readRecallEvent(session, nodes[callIndex].seq) : undefined
  if (assistant?.type !== 'assistant/message' || assistant.data.turn !== current.data.turn || assistant.data.step !== current.data.step) {
    return { kind: 'missing', reason: 'The original model tool call no longer has a verified position in the model view.' }
  }

  const visible = provenance.retained.map((span) => ({ session: reference.session, span }))
  const remains = subtractSourceSpans(reference, visible)
  if (generation !== session.surface.contentGeneration) {
    return { kind: 'missing', reason: 'The source view changed during verification. Retry the recall.' }
  }
  // M1 emits this receipt only after the exact visible replacement message
  // matches the request and the attempt returns normally.
  if (remains?.length === 0) {
    return { kind: 'visible', seq: current.seq, presented: view?.presented.has(current.seq) === true, representative: provenance.representativeSeq }
  }
  const original = await readRecallOriginal(session, reference)
  if (
    !original ||
    original.event.data.message.id !== message.id ||
    original.event.data.message.toolCallId !== message.toolCallId ||
    !assistant.data.message.content.some(
      (block) =>
        block.type === 'tool-call' &&
        block.id === message.toolCallId &&
        block.name === original.call.data.name &&
        block.arguments === original.call.data.arguments
    )
  ) {
    return { kind: 'missing', reason: 'The uncovered original text could not be verified in this session log.', gaps: remains }
  }
  if (generation !== session.surface.contentGeneration) {
    return { kind: 'missing', reason: 'The source view changed during verification. Retry the recall.' }
  }
  if (!agent.ctx.get('tools')?.get(original.call.data.name, agent)) {
    return { kind: 'missing', reason: 'The original tool is unavailable in this agent scope.', gaps: remains }
  }
  return { kind: 'replace', generation, original, current, message, visible, provenance }
}

/** Describe verified ranges for recent visible replacements without returning source text. */
export async function inspectRecallRanges(ctx: Context, agent: Agent, snapshot: SessionSnapshot): Promise<string[]> {
  if (snapshot.uncertain) return []
  const { session } = agent
  const generation = session.surface.contentGeneration
  const nodes = snapshot.visible.filter((node) => node.role === 'tool' && node.replaced.length === 1).slice(-3)
  const rows: string[] = []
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
      const result = await inspect(ctx, agent, { session: snapshot.key, span })
      if (result.kind !== 'missing') ranges.push(formatRecallSpan(span))
      if (ranges.length === 3) break
    }
    if (ranges.length) rows.push('Replacement #' + node.seq + ' from original #' + original.seq + '. Recall ranges ' + ranges.join(', ') + '.')
  }
  return generation === session.surface.contentGeneration ? rows : []
}

export interface RecallCapacityDemand {
  readonly recallTokens: number
  readonly protectedSeqs: readonly number[]
}

export interface AutomaticRecallStep {
  readonly turn: number
  readonly step: number
  readonly input: readonly UserMessage[]
  readonly spans: readonly SourceSpan[]
  readonly valid: () => boolean
}

interface StagedAutomaticRecall {
  readonly position: AutomaticRecallStep
  readonly references: readonly ScopedSourceSpan[]
  readonly signal: AbortSignal
  readonly locks: Set<number>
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

  function currentAutomatic(agent: Agent, batch = automatic.get(agent)): batch is StagedAutomaticRecall {
    try {
      return !!batch && automatic.get(agent) === batch && owns(agent) && !batch.signal.aborted && batch.position.valid()
    } catch {
      return false
    }
  }

  async function stageAutomatic(agent: Agent, position: AutomaticRecallStep, signal: AbortSignal): Promise<void> {
    if (!canFitRecall || !position.spans.length || signal.aborted || !owns(agent)) return
    const { session } = agent
    const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
    const references = mergeSourceSpans(
      key,
      position.spans.filter((span) => inOwnSession(session, { session: key, span })).map((span) => ({ session: key, span: { ...span } }))
    ).map((span) => ({ session: key, span }))
    if (!references.length) return
    const batch = { position: { ...position, input: [...position.input] }, references, signal, locks: new Set<number>() }
    automatic.set(agent, batch)
    const generation = session.surface.contentGeneration
    for (const reference of references) {
      if (!currentAutomatic(agent, batch) || generation !== session.surface.contentGeneration) break
      try {
        const prepared = await inspect(ctx, agent, reference)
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

  function lockedSeqs(agent: Agent, additional: readonly ScopedSourceSpan[] = []): readonly number[] | undefined {
    if (!owns(agent)) return undefined
    const held = protectedView.get(agent)?.nodes
    const references = [...pending(agent), ...additional]
    const batch = automatic.get(agent)
    const stagedLocks = currentAutomatic(agent, batch) ? batch.locks : []
    if (!held?.size && !references.length) return [...stagedLocks]
    const snapshot = ctx.get('contaxisHost')?.read(agent.session).snapshot
    if (!snapshot || snapshot.uncertain) return undefined
    const locked = new Set(stagedLocks)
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

  async function recallPlan(agent: Agent, signal: AbortSignal): Promise<RecallCapacityDemand | undefined> {
    const protectedSeqs = lockedSeqs(agent)
    if (!protectedSeqs || signal.aborted) return undefined
    const batch = admittedRecalls.get(agent)
    if (!batch?.position) return { recallTokens: 0, protectedSeqs }
    const generation = agent.session.surface.contentGeneration
    const prices = new Map<number, RecallPrice>()
    const representatives = new Set<number>()
    for (const reference of batch.references) {
      const prepared = await inspect(ctx, agent, reference)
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
      !isDeepStrictEqual(protectedSeqs, lockedSeqs(agent))
    )
      return undefined
    const recallTokens = recallTokenDelta(agent, [...prices.values()])
    if (recallTokens !== undefined) return { recallTokens, protectedSeqs: [...new Set([...protectedSeqs, ...representatives])] }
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
    if (event.type !== 'turn/end' && event.type !== 'step/end') return
    const agent = ctx.get('agents')?.get(session.id)
    if (agent?.session !== session) return
    const staged = automatic.get(agent)
    if (staged?.position.turn === event.data.turn && (event.type === 'turn/end' || staged.position.step === event.data.step)) automatic.delete(agent)
    if (event.type !== 'turn/end') return
    const finished = event.data.reason.kind === 'completed' || event.data.reason.kind === 'max-tokens'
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
  // The reference was removed from model input. Only a step DSH would have
  // requested anyway can apply it, including an ordinary tool continuation.
  const onRequest: Events['agent/request'] = async ({ agent, signal, turn, step }, next) => {
    const config = await next()
    const admitted = admittedRecalls.get(agent)
    const position = admitted?.position
    const consumesBatch = position?.turn === turn && position.step === step
    if (!owns(agent) || signal.aborted) {
      if (consumesBatch) admittedRecalls.delete(agent)
      return config
    }
    if (admitted && consumesBatch) {
      budgetIssues.delete(agent)
      for (const reference of admitted.references) {
        try {
          const prepared = await inspect(ctx, agent, reference)
          if (prepared.kind === 'replace') {
            const replacement = await applyRecall(ctx, agent, reference, prepared, config, position.input, signal, owns)
            if (replacement && 'reason' in replacement) {
              const text = missing(reference, replacement.reason).text
              budgetIssues.set(agent, text)
            } else if (replacement) protect(agent, reference.span.seq, replacement.seq, prepared.provenance.representativeSeq)
          }
          if (prepared.kind === 'visible') protect(agent, reference.span.seq, prepared.seq)
          if (prepared.kind === 'missing') ctx.logger.debug(missing(reference, prepared.reason, prepared.gaps).text)
        } catch (error) {
          ctx.logger.debug('Contaxis could not apply queued recall for %s', formatRecallSpan(reference.span), error)
        }
      }
      admittedRecalls.delete(agent)
    }
    const staged = automatic.get(agent)
    if (staged?.position.turn === turn && staged.position.step === step && currentAutomatic(agent, staged)) {
      for (const reference of staged.references) {
        try {
          if (!currentAutomatic(agent, staged) || signal.aborted) break
          const prepared = await inspect(ctx, agent, reference)
          if (!currentAutomatic(agent, staged) || signal.aborted) break
          if (prepared.kind === 'visible') {
            continue
          }
          if (prepared.kind === 'replace') {
            const replacement = await applyRecall(ctx, agent, reference, prepared, config, staged.position.input, signal, () => currentAutomatic(agent, staged))
            if (replacement && 'seq' in replacement) protect(agent, reference.span.seq, replacement.seq, prepared.provenance.representativeSeq)
          }
        } catch (error) {
          ctx.logger.debug('Contaxis could not apply automatic recall for %s', formatRecallSpan(reference.span), error)
        }
      }
    }
    if (staged?.position.turn === turn && staged.position.step === step && automatic.get(agent) === staged) automatic.delete(agent)
    const guarded = protectedView.get(agent)
    if (guarded) guarded.attempt = { turn, step, unmapped: ctx.get('contaxisHost')?.read(agent.session).unmapped ?? 0 }
    return config
  }
  if (options.registerRequest) options.registerRequest(onRequest)
  else ctx.on('agent/request', onRequest)

  const handler = ({ agent, rawInput, signal }: Pick<CommandInvocation, 'agent' | 'rawInput' | 'signal'>): Promise<CommandResult> => {
    const span = parseRecallInput(rawInput)
    if (!span) return Promise.resolve({ kind: 'error', text: 'Use /contaxis recall #18 0 [6,15).' })
    const { session } = agent
    const reference = { session: sessionKeyFromHeader(session.header, session.inheritedEventCount), span }
    const run = async (): Promise<CommandResult> => {
      if (!owns(agent) || signal.aborted) return missing(reference, 'Recall is no longer active.')
      const prepared = await inspect(ctx, agent, reference)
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
        const existing = await inspect(ctx, agent, queuedRange)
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
        const protectedSeqs = assessment.kind === 'over-budget' && canFitRecall ? lockedSeqs(agent, [reference]) : undefined
        if (assessment.kind === 'over-budget' && canFitRecall && protectedSeqs) {
          const representative = prepared.provenance.representativeSeq
          const locks = representative === undefined ? protectedSeqs : [...new Set([...protectedSeqs, representative])]
          deferred = await canFitRecall(agent, assessment.recallTokens, locks, signal)
          if (
            !owns(agent) ||
            signal.aborted ||
            prepared.generation !== session.surface.contentGeneration ||
            !isDeepStrictEqual(queued, pending(agent)) ||
            !isDeepStrictEqual(protectedSeqs, lockedSeqs(agent, [reference]))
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
    lockedSeqs,
    recallPlan,
    lastIssue: (agent: Agent): string | undefined => (owns(agent) ? budgetIssues.get(agent) : undefined),
    protects: (agent: Agent): boolean => {
      const staged = automatic.get(agent)
      return owns(agent) && (protectedView.has(agent) || pending(agent).length > 0 || (currentAutomatic(agent, staged) && staged.locks.size > 0))
    },
  })
}

async function recallMessage(
  { original, message }: Extract<Inspection, { kind: 'replace' }>,
  ranges: readonly SourceSpan[]
): Promise<ToolResultMessage | undefined> {
  const content = [...message.content]
  const time = new Date(original.event.time).toISOString()
  for (const range of ranges) {
    const text = await original.read(range)
    if (text === undefined) return undefined
    content.push({ type: 'text', text: `\nHistorical tool evidence from ${original.call.data.name} at ${time}, ${formatRecallSpan(range)}:\n` })
    content.push({ type: 'text', text })
  }
  return { ...message, content }
}

async function applyRecall(
  ctx: Context,
  agent: Agent,
  reference: ScopedSourceSpan,
  prepared: Extract<Inspection, { kind: 'replace' }>,
  config: LlmCallConfig,
  admitted: readonly UserMessage[],
  signal: AbortSignal,
  owns: (agent: Agent) => boolean
) {
  const { session } = agent
  const { original, current, message, visible, generation, provenance } = prepared
  const meter = agent.ctx.get('tokenMeter')
  const ranges = subtractSourceSpans(reference, visible)
  if (!ranges?.length) return
  const after = await recallMessage(prepared, ranges)
  if (!after) {
    ctx.logger.debug('Contaxis could not verify recall for %s', formatRecallSpan(reference.span))
    return
  }
  const budget = await resolveRecallBudget(agent, signal, config)
  if (signal.aborted || !owns(agent) || !agent.ctx.get('tools')?.get(original.call.data.name, agent)) return
  if (session.surface.contentGeneration !== generation) return { reason: 'The source view changed before recall could be applied. Retry the recall.' }
  const assessment = assessRecallBudget(agent, budget, [{ before: message, after }], admitted)
  if (assessment.kind !== 'fits') return { reason: assessment.reason }
  if (!meter) return

  const replacement = replaceToolResult(session, meter, {
    current,
    content: after.content,
    expectedGeneration: generation,
    originalSeq: original.event.seq,
    representativeSeq: provenance.representativeSeq,
    retained: [...visible.map(({ span }) => span), ...ranges],
  })
  if (!replacement) ctx.logger.debug('Contaxis could not commit recall for %s', formatRecallSpan(reference.span))
  return replacement
}
