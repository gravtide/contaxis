import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { readSessionSourceSpan, sessionKeyFromHeader } from '../session/session-log'
import { readSourceSpan, sameSessionKey, type ScopedSourceSpan, type SourceSpan } from '../session/sources'

const position = z.int().nonnegative()
const span = z.object({ seq: position, block: position, start: position, end: position }).refine(({ start, end }) => start < end)
const sessionKey = z.object({
  id: z.string(),
  createdAt: position,
  version: position,
  cwd: z.string().optional(),
  isSeeded: z.boolean(),
  inheritedEventCount: position,
})
export const recallRequest = z.object({
  session: sessionKey,
  span,
})

export const recallSourceKind = 'contaxis-recall'

export type RecallSource = { kind: typeof recallSourceKind; form: 'recall'; reference: ScopedSourceSpan }

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'contaxis-recall': RecallSource
  }
}

export function parseRecallInput(rawInput: string): SourceSpan | undefined {
  const match = /^#(\d+)\s+(?:block\s+)?(\d+)\s+\[\s*(\d+)\s*,\s*(\d+)\s*\)$/u.exec(rawInput.trim())
  if (!match) return undefined
  const [, seq, block, start, end] = match
  const result = span.safeParse({ seq: Number(seq), block: Number(block), start: Number(start), end: Number(end) })
  return result.success && Number.isSafeInteger(result.data.seq + 1) ? result.data : undefined
}

export function formatRecallSpan({ seq, block, start, end }: SourceSpan): string {
  return `#${seq} block ${block} [${start},${end})`
}

export async function readRecallEvent(session: Session, seq: number): Promise<SessionEvent | undefined> {
  if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(seq + 1)) return undefined
  try {
    const events = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
    if (events.length === 1 && events[0].seq === seq) return events[0]
  } catch {
    // An unavailable log slice leaves this range unverified.
  }
}

/** An original result cites its execution event, never another result or a checkpoint. */
export async function readRecallOriginal(session: Session, reference: ScopedSourceSpan) {
  const { span } = reference
  if (!inOwnSession(session, reference)) return undefined
  const event = await readRecallEvent(session, span.seq)
  if (event?.type !== 'tool/result' || event.surfaceOp !== 'append') return undefined
  const { message, turn, step, error } = event.data
  if (message.isError !== false || error || message.toolCallId !== message.source.callId) return undefined
  const call = await readOriginalCall(session, event.seq, event.sourceEventSeqs, message.toolCallId)
  if (!call || call.data.turn !== turn || call.data.step !== step) return undefined
  // Reuse the checked immutable event for all slices of this block.
  const source = {
    header: session.header,
    inheritedEventCount: session.inheritedEventCount,
    readEvents: async () => [event],
  }
  if ((await readSessionSourceSpan(source, reference)) === undefined) return undefined
  return {
    event,
    call,
    async read(part: SourceSpan) {
      if (part.seq !== span.seq || part.block !== span.block || part.start < span.start || part.end > span.end) return undefined
      return readSessionSourceSpan(source, { session: reference.session, span: part })
    },
  }
}

export function inOwnSession(session: Session, reference: ScopedSourceSpan): boolean {
  return (
    sameSessionKey(reference.session, sessionKeyFromHeader(session.header, session.inheritedEventCount)) && reference.span.seq >= session.inheritedEventCount
  )
}

export async function readOriginalCall(session: Session, seq: number, sources: readonly number[] | undefined, callId: string) {
  if (sources?.length !== 1 || sources[0] >= seq || sources[0] < session.inheritedEventCount) return undefined
  const event = await readRecallEvent(session, sources[0])
  if (event?.type === 'tool/call' && event.data.callId === callId && event.data.name) return event
}

export function validVisibleSpan(text: string, ref: ScopedSourceSpan): boolean {
  const {
    session,
    span: { seq, block },
  } = ref
  return readSourceSpan({ session, seq, block, text }, ref) !== undefined
}
