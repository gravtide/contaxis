import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { inOwnSession, readOriginalCall, readRecallEvent, readRecallOriginal, validVisibleSpan } from '../../recovery/recall'
import { sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey, subtractSourceSpans, type ScopedSourceSpan, type SourceSpan } from '../../session/sources'
import { readToolReplacement, type ToolReplacementSource } from '../local/tool-replacement'

type ToolResult = SessionEvent<'tool/result'>
type Original = NonNullable<Awaited<ReturnType<typeof readRecallOriginal>>>

export type RecallInspection =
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

export async function inspectRecall(ctx: Context, agent: Agent, reference: ScopedSourceSpan, automatic = false): Promise<RecallInspection> {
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
      (automatic
        ? await verifyAutomaticPosition(agent, reference, messages, originalIndex)
        : await readOriginalCall(session, node.seq, node.sources, message.toolCallId))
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
  if (
    message?.role !== 'tool' ||
    current?.type !== 'tool/result' ||
    current.data.message !== message ||
    !provenance ||
    (automatic && provenance.representativeSeq !== undefined && !session.surface.nodes.includes(SessionSeq(provenance.representativeSeq)))
  ) {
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
  const checked = automatic ? await verifyAutomaticPosition(agent, reference, messages, index) : undefined
  if (automatic && (!checked || generation !== session.surface.contentGeneration)) {
    return { kind: 'missing', reason: 'The original read and its visible call could not be verified.' }
  }
  if (remains?.length === 0) {
    return { kind: 'visible', seq: current.seq, presented: view?.presented.has(current.seq) === true, representative: provenance.representativeSeq }
  }
  const original = checked ?? (await readRecallOriginal(session, reference))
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

/** A result can only be restored at the unique visible call which produced it. */
async function verifyAutomaticPosition(agent: Agent, reference: ScopedSourceSpan, messages: ReturnType<Session['deriveMessages']>, index: number) {
  const original = await readRecallOriginal(agent.session, reference)
  if (original?.call.data.name !== 'read' || !agent.ctx.get('tools')?.get('read', agent)) return undefined
  const result = messages[index]
  const { message } = original.event.data
  if (result?.role !== 'tool' || result.id !== message.id || result.toolCallId !== message.toolCallId) return undefined
  const calls = messages.flatMap((candidate, position) =>
    candidate.role === 'assistant'
      ? candidate.content.flatMap((block) => (block.type === 'tool-call' && block.id === message.toolCallId ? [{ block, position }] : []))
      : []
  )
  if (
    calls.length === 1 &&
    calls[0].position < index &&
    calls[0].block.name === original.call.data.name &&
    calls[0].block.arguments === original.call.data.arguments
  )
    return original
}

/** Map active read obligations to this surface. Archived reads leave no positional lock. */
export async function verificationReadPositions(ctx: Context, agent: Agent, originals: readonly number[], signal: AbortSignal): Promise<number[] | undefined> {
  if (!originals.length) return []
  const { session } = agent
  const snapshot = ctx.get('contaxisHost')?.read(session).snapshot
  if (
    !snapshot ||
    snapshot.uncertain ||
    session.header.version !== SESSION_FORMAT_VERSION ||
    !sameSessionKey(snapshot.key, sessionKeyFromHeader(session.header, session.inheritedEventCount))
  )
    return undefined
  const { contentGeneration: generation } = session.surface
  const cursor = session.seq
  const current = () => !signal.aborted && agent.session === session && session.seq === cursor && session.surface.contentGeneration === generation
  const visible = snapshot.visible.filter(({ empty }) => !empty)
  const messages = session.deriveMessages()
  const tools = visible.filter(({ role }) => role === 'tool')
  const protectedSeqs = new Set<number>()
  for (const seq of new Set(originals)) {
    if (!current() || seq < session.inheritedEventCount || seq >= cursor) return undefined
    const original = await readRecallEvent(session, seq)
    if (original?.type !== 'tool/result' || original.surfaceOp !== 'append' || original.data.error) return undefined
    const { message, turn, step } = original.data
    if (message.isError !== false || message.source.callId !== message.toolCallId) return undefined
    const call = await readOriginalCall(session, seq, original.sourceEventSeqs, message.toolCallId)
    if (call?.data.name !== 'read' || call.data.turn !== turn || call.data.step !== step) return undefined

    const results = tools.filter((node) => node.seq === seq || node.messageId === message.id || node.sources.includes(seq))
    const calls = messages.flatMap((entry, index) =>
      entry.role === 'assistant' &&
      entry.content.some(
        (block) => block.type === 'tool-call' && block.id === message.toolCallId && block.name === call.data.name && block.arguments === call.data.arguments
      )
        ? [visible[index].seq]
        : []
    )
    if (!results.length && !calls.length) continue

    // Protect possible visible positions even when their attribution is incomplete.
    // M3 separately verifies balanced groups and the remaining representative proofs.
    protectedSeqs.add(seq)
    for (const position of calls) protectedSeqs.add(position)
    for (const result of results) {
      protectedSeqs.add(result.seq)
      if (!result.replaced.length) continue
      const event = await readRecallEvent(session, result.seq)
      if (event?.type !== 'tool/result' || event.data.message.id !== message.id) continue
      const proof = await findReplacementSource(session, event, seq)
      const representative = proof?.representativeSeq
      if (representative === undefined) continue
      protectedSeqs.add(representative)
      if (tools.some((node) => node.seq === representative)) continue
      const prior = await readRecallEvent(session, representative)
      if (prior?.type !== 'tool/result' || prior.data.message.isError !== false) continue
      for (const node of tools) if (node.messageId === prior.data.message.id || node.sources.includes(representative)) protectedSeqs.add(node.seq)
    }
  }
  if (current()) return [...protectedSeqs]
}
