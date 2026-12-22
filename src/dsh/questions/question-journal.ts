import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { isDeepStrictEqual } from 'node:util'
import type { RequestKey } from '../../session/requests'
import { lateQuestionKind, questionToolName } from './question-data'

export interface QuestionPair {
  readonly call: SessionEvent<'tool/call'>
  readonly result: SessionEvent<'tool/result'>
  readonly header: SessionEvent<'request/header'>
  readonly assistant: SessionEvent<'assistant/message'>
  readonly closed: SessionEvent<'step/end'>
}

interface ClosedStep extends RequestKey {
  readonly claims: readonly UserMessage[]
  readonly calls: Map<string, SessionEvent<'tool/call'>>
  readonly results: Map<string, SessionEvent<'tool/result'>>
  assistant?: SessionEvent<'assistant/message'>
  invalid: boolean
}

function sameStep(a: RequestKey, b: RequestKey) {
  return a.turn === b.turn && a.step === b.step
}

/** Track the admitted call chain and inbox claims from the committed journal. */
export function createQuestionJournal(session: Session) {
  const queues: Record<'next-turn' | 'next-step', (UserMessage | undefined)[]> = { 'next-turn': [], 'next-step': [] }
  const callIds = new Map<string, number>()
  const pairs = new Map<string, QuestionPair>()
  const replies = new Map<string, number>()
  let claimed: UserMessage[] = []
  let step: ClosedStep | undefined
  let header: SessionEvent<'request/header'> | undefined
  let cursor = 0
  let failed = false
  let sync: Promise<boolean> | undefined

  function count(id: string) {
    callIds.set(id, (callIds.get(id) ?? 0) + 1)
  }

  function fold(event: SessionEvent) {
    const owned = event.seq >= session.inheritedEventCount
    if (owned && String(event.type) === 'tool/ptc-dispatch') {
      const id: unknown = Reflect.get(event.data, 'subCallId')
      if (typeof id === 'string') count(id)
      return
    }
    switch (event.type) {
      case 'agent/inbox/spliced': {
        const { target, start, removedCount = 0, inserted, outcome } = event.data
        if (start < 0 || removedCount < 0 || start + removedCount > queues[target].length) throw new Error('Invalid question inbox history')
        const messages = inserted.map((message) => (owned && message.source.kind === lateQuestionKind ? message : undefined))
        const removed = queues[target].splice(start, removedCount, ...messages).filter((message) => message !== undefined)
        if (outcome !== 'canceled') claimed.push(...removed)
        else {
          const restored = new Set(inserted.map((message) => message.id))
          const removedIds = new Set(removed.filter((message) => !restored.has(message.id)).map((message) => message.id))
          claimed = claimed.filter((message) => !removedIds.has(message.id))
        }
        break
      }
      case 'session/end-seed':
      case 'turn/end':
        claimed = []
        step = undefined
        break
      case 'step/start':
        step = owned ? { ...event.data, claims: claimed, calls: new Map(), results: new Map(), invalid: false } : undefined
        claimed = []
        break
      case 'request/header':
        header = event
        break
      case 'assistant/message':
        if (step && sameStep(step, event.data)) {
          if (step.assistant || event.data.interrupted || event.surfaceOp !== 'append' || event.data.message.source.kind !== 'model') step.invalid = true
          else step.assistant = event
        }
        break
      case 'tool/call':
        if (owned) count(event.data.callId)
        if (step && sameStep(step, event.data)) {
          if (step.calls.has(event.data.callId)) step.invalid = true
          step.calls.set(event.data.callId, event)
        }
        break
      case 'tool/result': {
        if (!step || !sameStep(step, event.data) || event.surfaceOp !== 'append') break
        const { toolCallId, source } = event.data.message
        const call = step.calls.get(toolCallId)
        if (
          !call ||
          step.results.has(toolCallId) ||
          source.kind !== 'tool' ||
          source.callId !== toolCallId ||
          event.sourceEventSeqs?.length !== 1 ||
          event.sourceEventSeqs[0] !== call.seq
        )
          step.invalid = true
        step.results.set(toolCallId, event)
        break
      }
      case 'step/end': {
        if (!step || !sameStep(step, event.data)) break
        const { assistant, calls, results } = step
        if (header && assistant && !step.invalid && header.seq < assistant.seq) {
          const declared = assistant.data.message.content.filter((block) => block.type === 'tool-call')
          if (
            declared.length === calls.size &&
            calls.size === results.size &&
            new Set(declared.map((block) => block.id)).size === calls.size &&
            declared.every((block) => {
              const call = calls.get(block.id)
              return call && call.seq > assistant.seq && call.data.name === block.name && call.data.arguments === block.arguments
            })
          ) {
            for (const call of calls.values()) {
              if (call.data.name === questionToolName)
                pairs.set(call.data.callId, { call, result: results.get(call.data.callId)!, assistant, header, closed: event })
            }
          }
        }
        step = undefined
        break
      }
      case 'user/message': {
        const { source } = event.data
        if (!owned || event.surfaceOp !== 'append' || source.kind !== lateQuestionKind) break
        // A repeated or conflicting tagged reply makes the relationship ambiguous, even if one copy looked valid.
        const matching = step?.claims.filter((message) => message.id === event.data.id && isDeepStrictEqual(message, event.data))
        const waiting = pairs.get(source.callId)
        const valid = waiting && waiting.closed.seq < event.seq && source.outcome === 'answered' && !event.sourceEventSeqs && matching?.length === 1
        replies.set(source.callId, valid && !replies.has(source.callId) ? event.seq : -1)
        break
      }
    }
  }

  async function scan() {
    try {
      const end = session.seq
      while (cursor < end) {
        const to = Math.min(cursor + 256, end)
        const rows = await session.readEvents(SessionLogOffset(cursor), SessionLogOffset(to))
        if (rows.length !== to - cursor) {
          failed = true
          return false
        }
        for (const row of rows) {
          if (row.seq !== cursor++) {
            failed = true
            return false
          }
          fold(row)
        }
      }
      return true
    } catch {
      failed = true
      return false
    }
  }

  return {
    async throughCurrent(signal?: AbortSignal): Promise<boolean> {
      while (!failed && !signal?.aborted && cursor < session.seq) {
        sync ??= scan().finally(() => {
          sync = undefined
        })
        if (!(await sync)) return false
      }
      return !failed && !signal?.aborted
    },
    pair(callId: string): QuestionPair | undefined {
      if (!failed && callIds.get(callId) === 1) return pairs.get(callId)
    },
    lateSeq(callId: string): number | undefined {
      return replies.get(callId)
    },
  }
}
