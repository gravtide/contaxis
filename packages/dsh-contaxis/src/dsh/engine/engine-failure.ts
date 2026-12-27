import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'

export class ManualCompactionRefusal extends ManualCompactionError {
  readonly reason: 'no-safe-history' | 'host-context'

  constructor(reason: 'no-safe-history' | 'host-context') {
    super(
      'summary',
      reason === 'host-context'
        ? 'The Contaxis policy rejected the selected history: it includes protected host context'
        : 'Contaxis found no safe manual compaction candidate'
    )
    this.reason = reason
  }
}

export class RepeatedCompactionFailure extends ManualCompactionError {
  constructor(cause: unknown) {
    super(cause instanceof ManualCompactionError ? cause.code : 'summary', 'The same Contaxis compaction basis already failed', { cause })
  }
}

export function formatManualCompactionFailure(error: ManualCompactionError): string {
  const failure = error instanceof RepeatedCompactionFailure && error.cause instanceof ManualCompactionError ? error.cause : error
  if (failure instanceof ManualCompactionRefusal) {
    return failure.reason === 'host-context'
      ? 'The selected history includes protected host context.'
      : 'No history can be safely compacted while keeping protected context.'
  }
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
