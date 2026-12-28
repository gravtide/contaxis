import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { expect, it } from 'vitest'
import { formatManualCompactionFailure, noSafeHistoryRefusal, protectedHistoryRefusal, RepeatedCompactionFailure } from '../../../src/dsh/engine/engine-failure'

it('names confirmed host context and in-place blockers with a next step', () => {
  const host = protectedHistoryRefusal([9, 10], [360])
  expect(host?.reason).toMatchObject({ kind: 'host-context', seqs: [9, 10], count: 2 })
  expect(host?.reason.next).toBe('Continue the conversation so a later closed turn can be compacted without it.')
  expect(host?.message).toContain('The Contaxis policy rejected the selected history: it includes protected host context at events #9, #10')
  expect(formatManualCompactionFailure(host!)).toBe(
    'The selected history includes protected host context at events #9, #10. Continue the conversation so a later closed turn can be compacted without it.'
  )

  const inPlace = protectedHistoryRefusal([], [360])
  expect(inPlace?.reason).toMatchObject({ kind: 'in-place-content', seqs: [360], count: 1 })
  expect(inPlace?.reason.next).toContain('Continue the conversation so a later closed turn can be compacted without it.')
  expect(formatManualCompactionFailure(inPlace!)).toBe(
    'The selected history includes content Contaxis keeps in place at events #360, such as image or file attachments or context Contaxis cannot compile. Continue the conversation so a later closed turn can be compacted without it. Images and files are never summarized; start a text-only session to read them again.'
  )
  expect(protectedHistoryRefusal([], [])).toBeUndefined()
})

it('bounds the reported blocker events and keeps the total', () => {
  const refusal = protectedHistoryRefusal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [])
  expect(refusal?.reason.seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(refusal?.reason.count).toBe(10)
  expect(formatManualCompactionFailure(refusal!)).toContain('at events #1, #2, #3, #4, #5, #6, #7, #8 (+2 more).')
})

it('keeps the generic no-safe-history refusal and names the step that can open a candidate', () => {
  const refusal = noSafeHistoryRefusal()
  expect(refusal.reason).toMatchObject({
    kind: 'no-safe-history',
    seqs: [],
    count: 0,
    next: 'Continue with one independent text turn, then try again when the session is idle.',
  })
  expect(formatManualCompactionFailure(refusal)).toBe(
    'No history can be safely compacted while keeping protected context. Continue with one independent text turn, then try again when the session is idle.'
  )
})

it('reuses the original failure code and message for a repeated compaction failure', () => {
  const original = new ManualCompactionError('persistence', 'The manual checkpoint could not be saved')
  const repeated = new RepeatedCompactionFailure(original)
  expect(repeated.code).toBe('persistence')
  expect(formatManualCompactionFailure(repeated)).toBe('Compaction was applied, but saving the checkpoint could not be confirmed.')

  const refused = protectedHistoryRefusal([9], [])
  const repeatedRefusal = new RepeatedCompactionFailure(refused)
  expect(repeatedRefusal.code).toBe('summary')
  expect(formatManualCompactionFailure(repeatedRefusal)).toBe(formatManualCompactionFailure(refused!))
})
