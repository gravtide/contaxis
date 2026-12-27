import { describe, expect, it } from 'vitest'
import { parseRecallInput } from '../../../src/recovery/recall'

describe('recall command positions', () => {
  it('parses a half-open Unicode-code-point range', () => {
    expect(parseRecallInput(' #18 0 [6, 15) ')).toEqual({ seq: 18, block: 0, start: 6, end: 15 })
    expect(parseRecallInput(' #18 block 0 [6, 15) ')).toEqual({ seq: 18, block: 0, start: 6, end: 15 })
  })

  it.each([
    'other-session #18 0 [6,15)',
    '#18 0 [6,6)',
    '#18 0 [15,6)',
    '#-18 0 [6,15)',
    '#18 0 [6,15]',
    '#18 0 [6,15) and #19 0 [0,1)',
    '#18 block [6,15)',
    '#18 blocks 0 [6,15)',
    '#9007199254740991 0 [6,15)',
    '#18 9007199254740992 [6,15)',
  ])('rejects %s', (input) => {
    expect(parseRecallInput(input)).toBeUndefined()
  })
})
