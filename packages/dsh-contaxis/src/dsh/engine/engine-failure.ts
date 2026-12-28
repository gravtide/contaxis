import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'

export type ManualCompactionRefusalKind = 'no-safe-history' | 'host-context' | 'in-place-content'

const refusalSeqLimit = 8

const continueNext = 'Continue the conversation so a later closed turn can be compacted without it.'

const noSafeHistoryNext = 'Continue with one independent text turn, then try again when the session is idle.'

export interface ManualCompactionRefusalReason {
  readonly kind: ManualCompactionRefusalKind
  /** Confirmed blocker events in ascending order, bounded for display. */
  readonly seqs: readonly number[]
  /** Total number of confirmed blocker events. */
  readonly count: number
  /** Actionable next step when one is known. */
  readonly next?: string
}

function bounded(seqs: readonly number[]): readonly number[] {
  return [...seqs].slice(0, refusalSeqLimit)
}

function positions(reason: ManualCompactionRefusalReason): string {
  if (!reason.seqs.length) return ''
  const shown = reason.seqs.map((seq) => '#' + seq).join(', ')
  const remaining = reason.count - reason.seqs.length
  return ' at events ' + shown + (remaining > 0 ? ' (+' + remaining + ' more)' : '')
}

function refusalDetail(reason: ManualCompactionRefusalReason): string {
  switch (reason.kind) {
    case 'host-context':
      return 'The Contaxis policy rejected the selected history: it includes protected host context' + positions(reason)
    case 'in-place-content':
      return 'The Contaxis policy rejected the selected history: it includes content Contaxis keeps in place' + positions(reason)
    case 'no-safe-history':
      return 'Contaxis found no safe manual compaction candidate'
  }
}

function refusalSummary(reason: ManualCompactionRefusalReason): string {
  const statement =
    reason.kind === 'host-context'
      ? 'The selected history includes protected host context' + positions(reason) + '.'
      : reason.kind === 'in-place-content'
        ? 'The selected history includes content Contaxis keeps in place' +
          positions(reason) +
          ', such as image or file attachments or context Contaxis cannot compile.'
        : 'No history can be safely compacted while keeping protected context.'
  return reason.next ? statement + ' ' + reason.next : statement
}

export class ManualCompactionRefusal extends ManualCompactionError {
  readonly reason: ManualCompactionRefusalReason

  constructor(reason: ManualCompactionRefusalReason) {
    super('summary', refusalDetail(reason))
    this.reason = reason
  }
}

/** Name the confirmed blockers in one matched region, preferring host context when both occur. */
export function protectedHistoryRefusal(hostContext: readonly number[], inPlace: readonly number[]): ManualCompactionRefusal | undefined {
  if (hostContext.length)
    return new ManualCompactionRefusal({
      kind: 'host-context',
      seqs: bounded(hostContext),
      count: hostContext.length,
      next: continueNext,
    })
  if (inPlace.length)
    return new ManualCompactionRefusal({
      kind: 'in-place-content',
      seqs: bounded(inPlace),
      count: inPlace.length,
      next: continueNext + ' Images and files are never summarized; start a text-only session to read them again.',
    })
  return undefined
}

/** No safe manual candidate exists in the present view; name the step that can open one. */
export function noSafeHistoryRefusal(): ManualCompactionRefusal {
  return new ManualCompactionRefusal({ kind: 'no-safe-history', seqs: [], count: 0, next: noSafeHistoryNext })
}

export class RepeatedCompactionFailure extends ManualCompactionError {
  constructor(cause: unknown) {
    super(cause instanceof ManualCompactionError ? cause.code : 'summary', 'The same Contaxis compaction basis already failed', { cause })
  }
}

export function formatManualCompactionFailure(error: ManualCompactionError): string {
  const failure = error instanceof RepeatedCompactionFailure && error.cause instanceof ManualCompactionError ? error.cause : error
  if (failure instanceof ManualCompactionRefusal) return refusalSummary(failure.reason)
  switch (failure.code) {
    case 'busy':
      return 'The agent is busy. Try compacting again when it is idle.'
    case 'cancelled':
      return 'Compaction cancelled.'
    case 'changed':
      return 'The session changed or its protected context could not be verified. Try compacting again.'
    case 'summary':
      return 'Compaction could not produce a useful summary. See the session log for details.'
    case 'commit':
      return 'The compaction result could not be verified. See the session log for details.'
    case 'persistence':
      return 'Compaction was applied, but saving the checkpoint could not be confirmed.'
    default: {
      const code: never = failure.code
      return `Compaction failed (${String(code)}). See the session log for details.`
    }
  }
}
