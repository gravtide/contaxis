import { SessionLogOffset, type Session, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { readSourceSpan, sameSessionKey, type ScopedSourceSpan, type SessionKey } from './sources'

export function sessionKeyFromHeader(header: SessionHeader, inheritedEventCount: number): SessionKey {
  const { id, createdAt, version, cwd, isSeeded } = header
  return { id, createdAt, version, ...(cwd === undefined ? {} : { cwd }), isSeeded, inheritedEventCount }
}

export function getLoggedMessage(event: SessionEvent) {
  switch (event.type) {
    case 'user/message':
      return event.data
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result':
      return event.data.message
  }
}

/**
 * Read one original text span through its owning session, including inherited or shadowed events.
 * An unverified span returns undefined. An empty result is a verified empty span.
 */
export async function readSessionSourceSpan(
  session: Pick<Session, 'header' | 'inheritedEventCount' | 'readEvents'>,
  reference: ScopedSourceSpan
): Promise<string | undefined> {
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  const { seq, block } = reference.span
  if (!sameSessionKey(key, reference.session) || seq < 0 || Object.is(seq, -0) || !Number.isSafeInteger(seq) || !Number.isSafeInteger(seq + 1)) {
    return undefined
  }

  let events: readonly SessionEvent[]
  try {
    events = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
  } catch {
    return undefined
  }

  const [event] = events
  if (events.length !== 1 || event?.seq !== seq) return undefined
  const content = getLoggedMessage(event)?.content[block]
  if (content?.type !== 'text') return undefined
  return readSourceSpan({ session: key, seq, block, text: content.text }, reference)
}
