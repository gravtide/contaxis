import type { ToolCallBlock, ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { requestsOriginalRetention } from '../../context/retention'
import type { RequestKey } from '../../session/requests'

type Result = SessionEvent<'tool/result'>

interface ReadResult {
  readonly seq: number
  readonly path: string
}

interface ToolCall {
  readonly block: ToolCallBlock
  seq?: number
  result?: Result
}

interface OpenStep extends RequestKey {
  readonly claims: readonly UserMessage[]
  readonly calls: Map<string, ToolCall>
  readDeclaration?: ToolSchema
  unpairedReads?: ToolCallBlock[]
  replied: boolean
  invalid: boolean
}

export interface RestoredReadRetention {
  readonly protectedSeqs: readonly number[]
  readonly previousBatch: readonly number[]
}

function sameStep(a: RequestKey, b: RequestKey): boolean {
  return a.turn === b.turn && a.step === b.step
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

/** A journal carries the read window and its renderer output, but no filesystem version token. */
function completeReadPath(call: ToolCall, result: Result): string | undefined {
  const { message, meta, error } = result.data
  const window = record(meta)
  const [block] = message.content
  if (error || message.isError || message.content.length !== 1 || block?.type !== 'text' || !window) return undefined
  const { path, offset, lines, totalLines } = window
  if (typeof path !== 'string' || !path || /[\n\r\0]/u.test(path) || offset !== 1 || !Array.isArray(lines) || lines.length !== totalLines) return undefined
  let args: Record<string, unknown> | undefined
  try {
    args = record(JSON.parse(call.block.arguments))
  } catch {
    return undefined
  }
  if (
    !args ||
    typeof args.file_path !== 'string' ||
    !args.file_path.trim() ||
    (args.offset !== undefined && args.offset !== 1) ||
    (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isSafeInteger(args.limit) || args.limit < 1 || lines.length > args.limit))
  )
    return undefined

  const numbered: string[] = []
  for (const [index, entry] of lines.entries()) {
    const line = record(entry)
    if (line?.number !== index + 1 || typeof line.text !== 'string' || /[\n\0]|\.\.\. \(line truncated to \d+ chars\)$/u.test(line.text)) return undefined
    numbered.push(String(index + 1) + ': ' + line.text)
  }
  const body = numbered.length ? numbered.join('\n') + '\n\n' : ''
  const expected = '<path>' + path + '</path>\n<type>file</type>\n<content>\n' + body + '(End of file - total ' + lines.length + ' lines)\n</content>'
  return block.text === expected ? path : undefined
}

/** Replay the live retention rule from committed, child-owned inputs and closed tool groups. */
export interface ReadAttempt {
  readonly call: ToolCallBlock
  readonly result?: Result
  readonly declaration?: ToolSchema
}

export interface ReadRetentionFacts {
  attempted?(reads: readonly ReadAttempt[]): void
  observed?(event: SessionEvent, step: RequestKey | undefined, claimed: boolean): void
  accepted(event: SessionEvent<'user/message'>, request: RequestKey): void
  closed(reads: readonly { readonly call: ToolCallBlock; readonly result: Result }[], event: SessionEvent<'step/end'>): void
  ended(turn: number): void
}

export function createReadRetentionFold(session: Session, facts?: ReadRetentionFacts) {
  const inherited = session.inheritedEventCount
  const queues: Record<'next-turn' | 'next-step', (UserMessage | undefined)[]> = { 'next-turn': [], 'next-step': [] }
  const protectedSeqs = new Set<number>()
  const admissions = new Map<UserMessage['id'], number>()
  let pending: UserMessage[] = []
  let lastBatch: ReadResult[] = []
  let retainingTurn: number | undefined
  let step: OpenStep | undefined
  let readDeclaration: ToolSchema | undefined

  function recordAttempts(current: OpenStep, closed: boolean) {
    if (!facts?.attempted) return
    const readCalls = [...current.calls.values()].filter(({ block }) => block.name === 'read')
    if (!readCalls.length && !current.unpairedReads?.length) return
    facts.attempted([
      ...readCalls.map(({ block, result }) => ({
        call: block,
        ...(closed && !current.invalid && current.replied ? { result, declaration: current.readDeclaration } : {}),
      })),
      ...(current.unpairedReads ?? []).map((call) => ({ call })),
    ])
  }
  function observe(event: SessionEvent): boolean {
    if (facts?.observed && event.seq >= inherited) {
      const claimed =
        event.type === 'user/message' &&
        event.surfaceOp === 'append' &&
        !event.sourceEventSeqs &&
        event.data.source.kind === 'user' &&
        step?.claims.filter((message) => message.id === event.data.id && isDeepStrictEqual(message, event.data)).length === 1
      facts.observed(event, step, claimed)
    }
    switch (event.type) {
      case 'agent/inbox/spliced': {
        const { target, start, removedCount = 0, inserted, outcome } = event.data
        const queue = queues[target]
        if (start < 0 || removedCount < 0 || start + removedCount > queue.length) return false
        // Retain only open ordinary claims. A previously accepted ordinary input
        // also owns its ID if a later replay gives it directive text.
        const removed = queue.splice(start, removedCount, ...inserted.map((message) => (message.source.kind === 'user' ? message : undefined)))
        if (outcome !== 'canceled') {
          for (const message of removed) if (message) pending.push(message)
        } else {
          const reinserted = new Set(inserted.map(({ id }) => id))
          const discarded = new Set(removed.flatMap((message) => (message && !reinserted.has(message.id) ? [message.id] : [])))
          pending = pending.filter(({ id }) => !discarded.has(id))
        }
        break
      }
      case 'request/header': {
        if (!facts?.attempted) break
        const declarations = event.data.header.tools?.filter(({ name }) => name === 'read')
        readDeclaration = declarations?.length === 1 ? declarations[0] : undefined
        break
      }
      case 'session/end-seed':
      case 'turn/end':
        if (event.type === 'turn/end') facts?.ended(event.data.turn)
        if (step && event.seq >= inherited) recordAttempts(step, false)
        retainingTurn = undefined
        pending = []
        step = undefined
        break
      case 'step/start':
        if (step && event.seq >= inherited) recordAttempts(step, false)
        step = { ...event.data, claims: pending, calls: new Map(), replied: false, invalid: false }
        pending = []
        break
      case 'user/message':
        if (
          step &&
          !admissions.has(event.data.id) &&
          event.surfaceOp === 'append' &&
          !event.sourceEventSeqs &&
          event.data.source.kind === 'user' &&
          step.claims.some((message) => message.id === event.data.id && isDeepStrictEqual(message, event.data))
        ) {
          // Reserve the identity on actual admission, never on queuing or claim.
          admissions.set(event.data.id, event.seq)
          if (event.seq < inherited) break
          if (requestsOriginalRetention(event.data)) {
            for (const { seq } of lastBatch) protectedSeqs.add(seq)
            retainingTurn = step.turn
          }
          facts?.accepted(event, step)
        }
        break
      case 'assistant/message':
        if (!step || !sameStep(step, event.data) || event.surfaceOp !== 'append') break
        if (step.replied || event.data.interrupted || event.data.message.source.kind !== 'model') step.invalid = true
        step.replied = true
        step.readDeclaration = readDeclaration
        for (const block of event.data.message.content) {
          if (block.type !== 'tool-call') continue
          if (step.calls.has(block.id)) step.invalid = true
          step.calls.set(block.id, { block })
        }
        break
      case 'tool/call': {
        if (!step || !sameStep(step, event.data)) break
        const call = step.calls.get(event.data.callId)
        if (!call || call.seq !== undefined || call.block.name !== event.data.name || call.block.arguments !== event.data.arguments) {
          step.invalid = true
          // An unpaired read still prevents a later call from being taken as the first.
          if (facts?.attempted && event.data.name === 'read') {
            const reads = (step.unpairedReads ??= [])
            reads.push({
              type: 'tool-call',
              id: event.data.callId,
              name: event.data.name,
              arguments: event.data.arguments,
            })
          }
        } else call.seq = event.seq
        break
      }
      case 'tool/result': {
        if (!step || !sameStep(step, event.data) || event.surfaceOp !== 'append') break
        const { message } = event.data
        const call = step.calls.get(message.toolCallId)
        if (
          !call ||
          call.result ||
          call.seq === undefined ||
          message.source.callId !== message.toolCallId ||
          event.sourceEventSeqs?.length !== 1 ||
          event.sourceEventSeqs[0] !== call.seq
        )
          step.invalid = true
        else call.result = event
        break
      }
      case 'step/end': {
        if (!step || !sameStep(step, event.data)) break
        if (event.seq >= inherited) {
          recordAttempts(step, true)
          const calls = [...step.calls.values()]
          const reads = calls.filter(({ block }) => block.name === 'read')
          if (!step.invalid && step.replied && calls.every(({ result }) => result)) {
            facts?.closed(
              reads.map(({ block, result }) => ({ call: block, result: result! })),
              event
            )
          }
          if (reads.length && (step.invalid || calls.some((call) => !call.result))) lastBatch = []
          else
            for (const call of reads) {
              const result = call.result!
              const path = result.seq >= inherited ? completeReadPath(call, result) : undefined
              if (!path || lastBatch.at(-1)?.path !== path) lastBatch = []
              if (!path) continue
              lastBatch.push({ seq: result.seq, path })
              if (retainingTurn === step.turn) protectedSeqs.add(result.seq)
            }
        }
        step = undefined
        break
      }
    }

    return true
  }

  return {
    observe,
    admittedAt: (id: UserMessage['id']) => admissions.get(id),
    snapshot: (): RestoredReadRetention => ({ protectedSeqs: [...protectedSeqs], previousBatch: lastBatch.map(({ seq }) => seq) }),
  }
}

/** Replay the same committed input and tool boundaries used by live memory. */
export async function restoreReadRetentionFold(session: Session, signal?: AbortSignal, facts?: ReadRetentionFacts) {
  const end = session.seq
  const fold = createReadRetentionFold(session, facts)
  try {
    for (let from = 0; from < end;) {
      const to = Math.min(from + 256, end)
      if (signal?.aborted) return undefined
      const events = await session.readEvents(SessionLogOffset(from), SessionLogOffset(to))
      if (events.length !== to - from) return undefined
      for (const event of events) if (event.seq !== from++ || !fold.observe(event)) return undefined
    }
    if (!signal?.aborted && session.seq === end) return fold
  } catch {
    // An unreadable or changing prefix cannot establish permission to reduce it.
  }
}

export async function restoreReadRetention(session: Session, signal?: AbortSignal): Promise<RestoredReadRetention | undefined> {
  return (await restoreReadRetentionFold(session, signal))?.snapshot()
}
