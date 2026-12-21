import type { CommandId } from '@deepseek-ai/dsh-commands'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import { SessionLogOffset, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { readCompactionEvent, sameSeqs } from './engine-selection'

type Checkpoint = SessionEvent<'user/message'>
type SummaryEvent = SessionEvent<'compaction/summary'>
type CompactionStart = SessionEvent<'compaction/start'>
type CompactionEnd = SessionEvent<'compaction/end'>

export interface CompactionAdoption {
  readonly start: CompactionStart
  readonly summary: SummaryEvent
  readonly checkpoint: Checkpoint
  readonly end?: CompactionEnd
}

function isCheckpoint(event: SessionEvent | undefined): event is Checkpoint {
  return event?.type === 'user/message' && event.data.source.kind === 'compact-checkpoint'
}

function matchesCheckpoint(start: CompactionStart, summary: SummaryEvent, checkpoint: Checkpoint): boolean {
  const { compactionId, sourceCommandId } = start.data
  const selected = summary.data.shadowedSeqs
  const op = checkpoint.surfaceOp
  return (
    summary.data.compactionId === compactionId &&
    summary.data.sourceCommandId === sourceCommandId &&
    checkpoint.data.source.kind === 'compact-checkpoint' &&
    checkpoint.data.source.compactionId === compactionId &&
    checkpoint.data.source.sourceCommandId === sourceCommandId &&
    op !== 'append' &&
    start.seq < summary.seq &&
    checkpoint.seq === summary.seq + 1 &&
    selected.length > 0 &&
    new Set(selected).size === selected.length &&
    selected.every((seq) => seq < start.seq) &&
    op.startSeq === selected[0] &&
    op.endSeq === selected.at(-1) &&
    summary.data.shadowedRange.start === op.startSeq &&
    summary.data.shadowedRange.end === op.endSeq &&
    sameSeqs(checkpoint.sourceEventSeqs ?? [], [start.seq, summary.seq, ...selected])
  )
}

function matchesEnd(start: CompactionStart, end: CompactionEnd): boolean {
  return start.data.compactionId === end.data.compactionId && start.data.sourceCommandId === end.data.sourceCommandId && start.data.turn === end.data.turn
}

/** Read back a checkpoint's host provenance after reopen, using its explicit log anchors. */
export async function readCompactionAdoption(session: Session, checkpointSeq: number): Promise<CompactionAdoption | undefined> {
  const checkpoint = await readCompactionEvent(session, checkpointSeq)
  if (!isCheckpoint(checkpoint) || checkpoint.surfaceOp === 'append') return undefined
  const [startSeq, summarySeq] = checkpoint.sourceEventSeqs ?? []
  if (startSeq === undefined || summarySeq === undefined || startSeq >= summarySeq || summarySeq + 1 !== checkpointSeq) return undefined
  const [start, summary, end] = await Promise.all([
    readCompactionEvent(session, startSeq),
    readCompactionEvent(session, summarySeq),
    readCompactionEvent(session, checkpointSeq + 1),
  ])
  if (start?.type !== 'compaction/start' || summary?.type !== 'compaction/summary' || !matchesCheckpoint(start, summary, checkpoint)) return undefined
  return { start, summary, checkpoint, ...(end?.type === 'compaction/end' && matchesEnd(start, end) ? { end } : {}) }
}

export type AdoptionCheck =
  { readonly kind: 'adopted'; readonly adoption: CompactionAdoption } | { readonly kind: 'not-adopted' } | { readonly kind: 'unknown' }

interface TransactionWindow {
  readonly from: number
  readonly to: number
  readonly manual: boolean
  readonly sourceCommandId?: CommandId
  readonly selected?: readonly SessionSeq[]
  readonly generation: number
  readonly result?: CompactionResult
}

/** Re-read only the interval written while this operation owned the session. */
export async function checkCompactionAdoption(session: Session, window: TransactionWindow): Promise<AdoptionCheck> {
  const events = await session.readEvents(SessionLogOffset(window.from), SessionLogOffset(window.to))
  if (events.length !== window.to - window.from || events.some((event, index) => event.seq !== window.from + index)) return { kind: 'unknown' }
  const starts = events.filter((event) => event.type === 'compaction/start')
  if (!starts.length && !window.result && session.surface.contentGeneration === window.generation) return { kind: 'not-adopted' }
  if (starts.length !== 1) return { kind: 'unknown' }
  const [start] = starts
  if ((start.data.turn === null) !== window.manual || start.data.sourceCommandId !== window.sourceCommandId) return { kind: 'unknown' }
  const closures = events.filter((event) => event.type === 'compaction/end')
  const summaries = events.filter((event) => event.type === 'compaction/summary')
  const checkpoints = events.filter(isCheckpoint)
  const [end] = closures
  if (closures.length > 1 || (end && !matchesEnd(start, end))) return { kind: 'unknown' }
  if (end?.data.error && !summaries.length && !checkpoints.length && session.surface.contentGeneration === window.generation) return { kind: 'not-adopted' }
  if (summaries.length !== 1 || checkpoints.length !== 1 || !window.selected) return { kind: 'unknown' }
  const [summary] = summaries
  const [checkpoint] = checkpoints
  if (end && end.seq <= checkpoint.seq) return { kind: 'unknown' }
  if (!matchesCheckpoint(start, summary, checkpoint) || !sameSeqs(window.selected, summary.data.shadowedSeqs)) return { kind: 'unknown' }
  const { result } = window
  if (
    result &&
    (!end ||
      result.compactionId !== start.data.compactionId ||
      result.startSeq !== start.seq ||
      result.summarySeq !== summary.seq ||
      result.endSeq !== end.seq ||
      result.sourceCommandId !== start.data.sourceCommandId ||
      !sameSeqs(result.shadowedSeqs, summary.data.shadowedSeqs) ||
      !isDeepStrictEqual(result.summary, summary.data.summary))
  )
    return { kind: 'unknown' }
  return { kind: 'adopted', adoption: { start, summary, checkpoint, end } }
}
