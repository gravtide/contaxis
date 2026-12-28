import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { reconcileSnapshot, reconcileStructuralSnapshot } from '../../session/projection'
import type { SessionSnapshot, VisibleNode } from '../../session/projection'
import { getLoggedMessage, sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey } from '../../session/sources'
import type { SessionKey, SourceSpan } from '../../session/sources'

export interface VisibleMessage {
  readonly node: VisibleNode
  readonly message: Message
}

/** Structural matching against the host-derived request; it proves nothing about originals. */
export function matchRequest(session: Session, snapshot: SessionSnapshot, request: GenerateOptions, structural = false): readonly VisibleMessage[] | undefined {
  const reconciled = structural ? reconcileStructuralSnapshot(snapshot, session) : reconcileSnapshot(snapshot, session)
  if (reconciled.uncertain) return undefined
  const messages = session.deriveMessages()
  if (messages.length !== request.messages.length) return undefined

  const matched: VisibleMessage[] = []
  let index = 0
  for (const node of snapshot.visible) {
    if (node.empty) continue
    const message = messages[index]
    if (message?.role !== node.role || message.id !== node.messageId || !isDeepStrictEqual(message, request.messages[index])) {
      return undefined
    }
    index++
    // The route can filter whole developer nodes after this hook. Attachments can also become placeholder text.
    if (message.role === 'developer') continue
    const hasAttachment = message.content.some(({ type }) => type === 'file' || type === 'image')
    if (hasAttachment && !message.content.some((block) => block.type === 'text' && block.text.length > 0)) continue
    matched.push({ node, message })
  }
  if (index === messages.length) return matched
}

export interface TextCoverage {
  readonly spans: readonly SourceSpan[]
  readonly complete: boolean
}

/**
 * Compare one delivered message with its logged original. The caller must already hold a
 * complete proof that the node's live projection is its original plus the verified marks.
 */
export function coverageOf(session: Session, key: SessionKey, { node, message }: VisibleMessage, event: SessionEvent): TextCoverage | undefined {
  if (!sameSessionKey(key, sessionKeyFromHeader(session.header, session.inheritedEventCount))) return undefined
  if (node.replaced.length) return { spans: [], complete: false }
  if (event.seq !== node.seq || event.surfaceOp !== 'append') return undefined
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
