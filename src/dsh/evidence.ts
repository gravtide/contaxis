import { deriveEventMessage, SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { HandoffSource } from '../compaction/handoff'
import { extractTextBlocks } from '../recovery/evidence'
import { getLoggedMessage } from '../session/session-log'
import { readRecallEvent } from '../recovery/recall'
import { readToolReplacement } from './tool-replacement'

type Original = SessionEvent<'user/message' | 'assistant/message' | 'tool/result' | 'system/message' | 'developer/message'>
type ToolResult = SessionEvent<'tool/result'>
type EventReader = (seq: number) => Promise<SessionEvent | undefined>

const stepEvidenceLimit = 256

function matchesSurface(session: Session, seqs: readonly number[]): boolean {
  const { nodes } = session.surface
  const index = nodes.indexOf(SessionSeq(seqs[0]))
  return index >= 0 && seqs.every((seq, offset) => nodes[index + offset] === seq)
}

async function originalResult(session: Session, read: EventReader, current: ToolResult): Promise<ToolResult | undefined> {
  let event = current
  let originalSeq = event.seq
  while (event.surfaceOp !== 'append') {
    const source = await readToolReplacement(session, event)
    if (!source || (event !== current && source.originalSeq !== originalSeq)) return undefined
    originalSeq = SessionSeq(source.originalSeq)
    const prior = await read(event.surfaceOp.startSeq)
    if (prior?.type !== 'tool/result' || prior.seq >= event.seq) return undefined
    event = prior
  }
  if (event.seq === originalSeq) return event
}

async function previousStepTurn(session: Session, seq: number): Promise<number | undefined> {
  const start = Math.max(session.inheritedEventCount, seq - stepEvidenceLimit)
  const events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(seq))
  if (events.length !== seq - start) return undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.seq !== start + index) return undefined
    if (event.type === 'step/start') return positiveInteger(event.data.turn) ? event.data.turn : undefined
    if (event.type === 'turn/start' || event.type === 'step/end' || event.type === 'turn/end' || event.type === 'session/end-seed') return undefined
  }
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

async function hasClosedToolStep(session: Session, result: ToolResult): Promise<boolean> {
  const start = result.seq + 1
  const end = Math.min(session.seq, start + stepEvidenceLimit)
  const events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(end))
  if (events.length !== end - start) return false
  for (const [index, event] of events.entries()) {
    if (event.seq !== start + index) return false
    if (event.type === 'step/end') return event.data.turn === result.data.turn && event.data.step === result.data.step
    if (
      event.type === 'turn/end' ||
      event.type === 'step/start' ||
      event.type === 'session/end-seed' ||
      event.type === 'tool/call' ||
      (event.type === 'tool/result' && event.surfaceOp === 'append')
    )
      return false
  }
  return false
}

async function extractSources(
  session: Session,
  events: readonly Original[],
  read: EventReader,
  signal: AbortSignal | undefined
): Promise<HandoffSource[] | undefined> {
  const sources: HandoffSource[] = []
  let group: SessionEvent<'assistant/message'> | undefined
  const pending = new Map<string, { name: string; arguments: string }>()
  for (const event of events) {
    signal?.throwIfAborted()
    const message = getLoggedMessage(event)
    if (!message) return undefined
    if (session.deriveEventMessage(event) !== deriveEventMessage(event)) return undefined
    if (pending.size && event.type !== 'tool/result') return undefined
    switch (event.type) {
      case 'system/message':
      case 'developer/message':
        if (message.content.length) return undefined
        break
      case 'user/message': {
        if (
          event.data.role !== 'user' ||
          event.data.source.kind !== 'user' ||
          event.sourceEventSeqs ||
          event.data.content.some((block) => block.type !== 'text')
        ) {
          return undefined
        }
        const turn = await previousStepTurn(session, event.seq)
        if (turn === undefined) return undefined
        sources.push(...extractTextBlocks(message, { seq: event.seq, turn, role: 'user' }))
        break
      }
      case 'assistant/message': {
        const { turn, step, interrupted } = event.data
        if (
          event.data.message.role !== 'assistant' ||
          event.data.message.source.kind !== 'model' ||
          !positiveInteger(turn) ||
          !positiveInteger(step) ||
          interrupted
        )
          return undefined
        for (const block of event.data.message.content) {
          if (block.type === 'text' || block.type === 'reasoning') continue
          if (block.type !== 'tool-call' || !block.id || !block.name || pending.has(block.id)) return undefined
          pending.set(block.id, block)
        }
        if (pending.size) group = event
        sources.push(...extractTextBlocks(message, { seq: event.seq, turn, role: 'assistant' }))
        break
      }
      case 'tool/result': {
        const { turn, step, message } = event.data
        const id = message.toolCallId
        const declared = pending.get(id)
        const cited = event.sourceEventSeqs
        if (
          group?.data.turn !== turn ||
          group.data.step !== step ||
          !declared ||
          cited?.length !== 1 ||
          cited[0] <= group.seq ||
          cited[0] >= event.seq ||
          message.role !== 'tool' ||
          message.source.kind !== 'tool' ||
          message.source.callId !== id ||
          typeof message.isError !== 'boolean' ||
          message.content.some((block) => block.type !== 'text')
        )
          return undefined
        const call = await read(cited[0])
        if (
          call?.type !== 'tool/call' ||
          call.data.callId !== id ||
          call.data.turn !== turn ||
          call.data.step !== step ||
          call.data.name !== declared.name ||
          call.data.arguments !== declared.arguments
        )
          return undefined
        pending.delete(id)
        if (pending.size === 0 && !(await hasClosedToolStep(session, event))) return undefined
        sources.push(...extractTextBlocks(message, { seq: event.seq, turn, role: 'tool', toolName: call.data.name, isError: message.isError }))
        break
      }
    }
  }
  return pending.size === 0 ? sources : undefined
}

/** Read trusted original text in the order of a contiguous current surface range. */
export async function extractEvidence(session: Session, seqs: readonly number[], signal?: AbortSignal): Promise<readonly HandoffSource[] | undefined> {
  if (
    signal?.aborted ||
    !seqs.length ||
    session.header.version !== SESSION_FORMAT_VERSION ||
    seqs.some((seq) => !Number.isSafeInteger(seq) || Object.is(seq, -0) || seq < session.inheritedEventCount) ||
    !matchesSurface(session, seqs)
  )
    return undefined
  const { contentGeneration } = session.surface
  const reads = new Map<number, Promise<SessionEvent | undefined>>()
  const read: EventReader = (seq) => {
    signal?.throwIfAborted()
    if (seq < session.inheritedEventCount) return Promise.resolve(undefined)
    const cached = reads.get(seq)
    if (cached) return cached
    const pending = readRecallEvent(session, seq)
    reads.set(seq, pending)
    return pending
  }
  try {
    const events: Original[] = []
    for (const seq of seqs) {
      const event = await read(seq)
      if (event?.type === 'tool/result') {
        const original = await originalResult(session, read, event)
        if (!original) return undefined
        events.push(original)
      } else if (
        event?.surfaceOp === 'append' &&
        (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'system/message' || event.type === 'developer/message')
      ) {
        events.push(event)
      } else return undefined
    }
    if (events.some((event, index) => index > 0 && event.seq <= events[index - 1].seq)) return undefined
    const sources = await extractSources(session, events, read, signal)
    if (!signal?.aborted && session.surface.contentGeneration === contentGeneration && matchesSurface(session, seqs)) return sources
  } catch {
    // A changing, cancelled, or unavailable source view cannot authorize a cut.
  }
}
