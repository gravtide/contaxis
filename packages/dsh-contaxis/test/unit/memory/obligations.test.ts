import { expect, it } from 'vitest'
import { activeMemoryReasons, addMemoryReason, endMemoryReason } from '../../../src/memory/obligations'
import type { SessionKey } from '../../../src/session/sources'

const session: SessionKey = { id: 's', version: 4, createdAt: 1, inheritedEventCount: 0, isSeeded: false }
const span = (seq: number) => ({ seq, block: 0, start: 0, end: 6 })
const source = (seq: number) => ({ session, span: span(seq) })

it('keeps independent reasons with source and exclusive release evidence', () => {
  const a = source(10)
  const pin = { kind: 'retention', duty: 'verbatim', since: 20, basis: span(20) } as const
  const failure = { kind: 'counterevidence', duty: 'recoverable', since: 10, basis: span(10) } as const
  const first = addMemoryReason([], a, failure)
  const both = addMemoryReason(first, a, pin)
  expect(addMemoryReason(both, a, pin)).toBe(both)
  const after = endMemoryReason(both, a, pin, { at: 25, basis: span(25) })
  expect(activeMemoryReasons(after[0], 24)).toHaveLength(2)
  expect(activeMemoryReasons(after[0], 25)).toEqual([failure])
  expect(after[0].reasons[1].ended).toEqual({ at: 25, basis: span(25) })
})
