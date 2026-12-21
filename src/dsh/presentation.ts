import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { reconcileSnapshot } from '../session/projection'
import type { SessionSnapshot, VisibleNode } from '../session/projection'
import { getLoggedMessage, sessionKeyFromHeader } from '../session/session-log'
import { sameSessionKey } from '../session/sources'
import type { SessionKey, SourceSpan } from '../session/sources'

export interface VisibleMessage {
  readonly node: VisibleNode
  readonly message: Message
}

export function matchRequest(session: Session, snapshot: SessionSnapshot, request: GenerateOptions): readonly VisibleMessage[] | undefined {
  if (reconcileSnapshot(snapshot, session).uncertain) return undefined
  const messages = session.deriveMessages()
  if (messages.length !== request.messages.length) return undefined

  const matched: VisibleMessage[] = []
  for (const node of snapshot.visible) {
    if (node.empty) continue
    const index = matched.length
    const message = messages[index]
    if (message?.role !== node.role || message.id !== node.messageId || !isDeepStrictEqual(message, request.messages[index])) {
      return undefined
    }
    matched.push({ node, message })
  }
  if (matched.length === messages.length) return matched
}

export interface TextCoverage {
  readonly spans: readonly SourceSpan[]
  readonly complete: boolean
}

/** Read one immutable event. Matching a derivative never verifies its cited source text. */
export async function verifyText(session: Session, key: SessionKey, { node, message }: VisibleMessage): Promise<TextCoverage | undefined> {
  if (!sameSessionKey(key, sessionKeyFromHeader(session.header, session.inheritedEventCount))) return undefined
  if (node.replaced.length) return { spans: [], complete: false }
  const [event] = await session.readEvents(node.seq as SessionLogOffset, (node.seq + 1) as SessionLogOffset)
  if (!event || event.seq !== node.seq || event.surfaceOp !== 'append') return undefined
  if (event.type === 'user/message' && String(event.data.source.kind) === 'compact-checkpoint') return { spans: [], complete: false }
  const original = getLoggedMessage(event)
  if (!original || original.id !== message.id || original.role !== message.role) return undefined

  const spans: SourceSpan[] = []
  let complete = original.content.length === message.content.length
  for (const [block, actual] of message.content.entries()) {
    const source = original.content[block]
    if (source?.type !== 'text' || actual.type !== 'text' || source.text !== actual.text) {
      complete = false
      continue
    }
    let end = 0
    for (let offset = 0; offset < source.text.length; end++) {
      const codePoint = source.text.codePointAt(offset)!
      offset += codePoint > 0xffff ? 2 : 1
    }
    if (end > 0) spans.push({ seq: node.seq, block, start: 0, end })
  }
  return { spans, complete }
}
