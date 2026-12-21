import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import type { SourceSpan } from './sources'
export { decisionRevisions, projectDecisionEffects } from './decision-effects'
export type { DecisionEffect, QuestionConfirmation } from './decision-effects'

/** An original text block and, when available, its verified host question attribution. */
export interface DecisionSource {
  readonly seq: number
  readonly block: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly turn: number
  readonly toolName?: string
  readonly isError?: boolean
  readonly question?: QuestionEvidence
  /** Present only for a subsequently admitted ordinary user message with a reused ID. */
  readonly userReplay?: UserReplay
}

type UserReplay = { readonly kind: 'replay' | 'conflict'; readonly originalSeq: number }
type UserEvent = SessionEvent<'user/message'>

interface UserIdentities {
  offset: number
  readonly first: Map<string, { seq: number; conflicted: boolean }>
  readonly repeated: Map<number, UserReplay>
  reading: Promise<unknown>
}

const identities = new WeakMap<Session, UserIdentities>()
const identityReadSize = 256

function ordinaryUser(event: SessionEvent): event is UserEvent {
  return event.type === 'user/message' && event.surfaceOp === 'append' && event.data.role === 'user' && event.data.source.kind === 'user'
}

/** Verify an adopted message against the first appearance of its ID in this log. */
export async function readUserOccurrence(session: Session, event: UserEvent, signal?: AbortSignal): Promise<{ readonly replay?: UserReplay } | undefined> {
  if (!ordinaryUser(event) || event.seq < session.inheritedEventCount || event.seq >= session.seq) return undefined
  let state = identities.get(session)
  if (!state) {
    state = { offset: 0, first: new Map(), repeated: new Map(), reading: Promise.resolve() }
    identities.set(session, state)
  }
  const index = state
  const read = index.reading
    .then(async () => {
      while (index.offset <= event.seq) {
        signal?.throwIfAborted()
        const start = index.offset
        const end = Math.min(event.seq + 1, start + identityReadSize)
        const batch = await session.readEvents(SessionLogOffset(start), SessionLogOffset(end))
        if (batch.length !== end - start || batch.some((item, offset) => item.seq !== start + offset)) return undefined
        for (const item of batch) {
          signal?.throwIfAborted()
          if (ordinaryUser(item)) {
            const first = index.first.get(item.data.id)
            if (!first) {
              index.first.set(item.data.id, { seq: item.seq, conflicted: false })
            } else {
              let conflicted = first.conflicted || first.seq < session.inheritedEventCount
              if (!conflicted) {
                const original =
                  first.seq >= start ? batch[first.seq - start] : (await session.readEvents(SessionLogOffset(first.seq), SessionLogOffset(first.seq + 1)))[0]
                if (!original || original.seq !== first.seq || !ordinaryUser(original)) return undefined
                conflicted = !isDeepStrictEqual(original.data.content, item.data.content)
              }
              signal?.throwIfAborted()
              first.conflicted = conflicted
              index.repeated.set(item.seq, { kind: conflicted ? 'conflict' : 'replay', originalSeq: first.seq })
            }
          }
          index.offset = item.seq + 1
        }
      }
      if (signal?.aborted) return undefined
      return { replay: index.repeated.get(event.seq) }
    })
    .catch(() => undefined)
  index.reading = read
  return read
}

export interface QuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

export type QuestionAnswer = { readonly state: 'answered'; readonly selected: readonly string[]; readonly custom?: string } | { readonly state: 'skipped' }

interface QuestionCallEvidence {
  readonly callSeq: number
  readonly callId: string
  readonly arguments: string
  readonly resultSeq: number
}

type AnsweredQuestion = QuestionItem & { readonly answer: QuestionAnswer }

/** Questions are addressed by call sequence and question ID, within the owning session. */
export type QuestionEvidence = QuestionCallEvidence &
  (
    | { readonly form: 'immediate'; readonly questions: readonly AnsweredQuestion[] }
    | { readonly form: 'pending'; readonly questions: readonly QuestionItem[] }
    | { readonly form: 'late'; readonly questions: readonly AnsweredQuestion[] }
  )

export interface DecisionReplacement {
  readonly previous: SourceSpan
  readonly current: SourceSpan
}

export interface DecisionRevisions {
  readonly revisions: readonly DecisionReplacement[]
  /** Source keys have the form `seq/block`. */
  readonly uncertain: ReadonlySet<string>
}
