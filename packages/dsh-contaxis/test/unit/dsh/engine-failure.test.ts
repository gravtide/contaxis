import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { expect, it } from 'vitest'
import { formatManualCompactionFailure, ManualCompactionRefusal, RepeatedCompactionFailure } from '../../../src/dsh/engine/engine-failure'

it('formats refusals by reason', () => {
  expect(formatManualCompactionFailure(new ManualCompactionRefusal('host-context'))).toBe('The selected history includes protected host context.')
  expect(formatManualCompactionFailure(new ManualCompactionRefusal('no-safe-history'))).toBe(
    'No history can be safely compacted while keeping protected context.'
  )
})

it('reuses the original failure code and message for a repeated compaction failure', () => {
  const original = new ManualCompactionError('persistence', 'The manual checkpoint could not be saved')
  const repeated = new RepeatedCompactionFailure(original)
  expect(repeated.code).toBe('persistence')
  expect(formatManualCompactionFailure(repeated)).toBe('Compaction was applied, but saving the checkpoint could not be confirmed.')
})
