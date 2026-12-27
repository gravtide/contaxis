import { describe, expect, it } from 'vitest'
import {
  mergeSourceSpans,
  readSourceSpan,
  sameSessionKey,
  subtractSourceSpans,
  validateSourceSpan,
  type ScopedSourceSpan,
  type SessionKey,
  type SourceBlock,
} from '../../../src/session/sources.ts'

const session: SessionKey = {
  id: 'session',
  createdAt: 100,
  version: 4,
  cwd: '/work',
  isSeeded: false,
  inheritedEventCount: 0,
}

function reference(start: number, end: number, block = 0, seq = 0, owner = session): ScopedSourceSpan {
  return { session: owner, span: { seq, block, start, end } }
}

describe('session identity', () => {
  it('compares independent keys by value, including absent working directories', () => {
    expect(sameSessionKey(session, { ...session })).toBe(true)
    const withoutCwd = { id: 'session', createdAt: 100, version: 4, isSeeded: false, inheritedEventCount: 0 }
    expect(sameSessionKey(withoutCwd, { ...withoutCwd })).toBe(true)
    expect(sameSessionKey(session, withoutCwd)).toBe(false)
  })

  it.each([{ id: 'other' }, { createdAt: 101 }, { version: 3 }, { cwd: '/other' }, { isSeeded: true }, { inheritedEventCount: 5 }])(
    'distinguishes changes to %o',
    (change) => {
      expect(sameSessionKey(session, { ...session, ...change })).toBe(false)
    }
  )
})

describe('source span lookup', () => {
  const source: SourceBlock = { session, seq: 0, block: 0, text: '中𠮷e\u0301\r\n文' }

  it('reads exact code points, preserving combining characters and line endings', () => {
    expect(validateSourceSpan(source, reference(1, 6))).toBe(true)
    expect(readSourceSpan(source, reference(1, 2))).toBe('𠮷')
    expect(readSourceSpan(source, reference(1, 6))).toBe('𠮷e\u0301\r\n')
    expect(readSourceSpan(source, reference(3, 4))).toBe('\u0301')
    expect(readSourceSpan(source, reference(6, 7))).toBe('文')
  })

  it('reads valid empty ranges at the start and end of a block', () => {
    expect(readSourceSpan(source, reference(0, 0))).toBe('')
    expect(readSourceSpan(source, reference(7, 7))).toBe('')
    expect(readSourceSpan({ ...source, text: '' }, reference(0, 0))).toBe('')
  })

  it.each([
    reference(0, 8),
    reference(8, 8),
    reference(2, 1),
    reference(-1, 1),
    reference(-0, 1),
    reference(0, 1.5),
    reference(0, Infinity),
    reference(0, Number.MAX_SAFE_INTEGER + 1),
    reference(NaN, 1),
    reference(0, 1, 1),
    reference(0, 1, 0, 1),
    reference(0, 1, 0, 0, { ...session, createdAt: 101 }),
  ])('rejects %o', (target) => {
    expect(validateSourceSpan(source, target)).toBe(false)
    expect(readSourceSpan(source, target)).toBeUndefined()
  })
})

describe('source coverage', () => {
  it('merges overlapping and adjacent intervals within each event and block', () => {
    const spans = [
      reference(4, 6),
      reference(0, 3),
      reference(3, 5),
      reference(2, 4),
      reference(6, 8),
      reference(9, 10),
      reference(8, 9, 1),
      reference(8, 9, 0, 1),
      reference(8, 8),
      reference(8, 9, 0, 0, { ...session, inheritedEventCount: 1 }),
    ]

    expect(mergeSourceSpans(session, spans)).toEqual([reference(0, 8).span, reference(9, 10).span, reference(8, 9, 1).span, reference(8, 9, 0, 1).span])
    expect(spans[0]).toEqual(reference(4, 6))
  })

  it('leaves a single uncovered code point after clipping coverage at the target boundaries', () => {
    const verified = [
      reference(8, 15),
      reference(0, 7),
      reference(3, 6),
      reference(7, 8, 1),
      reference(7, 8, 0, 1),
      reference(7, 8, 0, 0, { ...session, createdAt: 101 }),
    ]

    expect(subtractSourceSpans(reference(2, 10), verified)).toEqual([reference(7, 8).span])
  })

  it('preserves gaps around intersecting coverage and ignores empty or invalid intervals', () => {
    const verified = [reference(5, 7), reference(3, 6), reference(2, 2), reference(1, NaN), reference(12, 14)]

    expect(subtractSourceSpans(reference(1, 10), verified)).toEqual([reference(1, 3).span, reference(7, 10).span])
    expect(subtractSourceSpans(reference(1, 1), verified)).toEqual([])
    expect(subtractSourceSpans(reference(2, 1), verified)).toBeUndefined()
    expect(subtractSourceSpans(reference(3, 6), verified)).toEqual([])
  })
})
