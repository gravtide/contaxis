import { describe, expect, it, vi } from 'vitest'
import { planDuplicate, planLogExcerpt, type ReadCandidate } from '../../../src/context/pruning'
import { readSourceSpan, type SessionKey } from '../../../src/session/sources'

const original: ReadCandidate = Object.freeze({
  seq: 13,
  callId: '<fake-call-tag>',
  scope: 'fixture',
  targetKey: 'object',
  version: 'v1',
  argumentsKey: '{}',
  text: '第一行\r\n中𠮷间\r\n尾行\r\n'.repeat(50),
  presented: true,
  protected: false,
})
const latest: ReadCandidate = Object.freeze({
  ...original,
  seq: 30,
  callId: '<fake-representative-tag>',
  presented: false,
  protected: true,
})
const estimate = (text: string) => 12 + text.length

describe('duplicate reads', () => {
  it('uses only event locations and measures both whole tool-result alternatives', () => {
    const meter = vi.fn(estimate)
    const plan = planDuplicate(original, latest, meter)
    expect(plan).toBeDefined()
    expect(plan?.text).toContain('Original event #13')
    expect(plan?.text).toContain('full result at event #30')
    expect(plan?.text).not.toMatch(/fake-|第一行/u)
    expect(meter.mock.calls).toEqual([[original.text], [plan?.text]])
    expect(plan?.savedTokens).toBe(estimate(original.text) - estimate(plan!.text))
  })

  it.each([
    { seq: 0 },
    { seq: original.seq },
    { seq: 31.5 },
    { seq: Infinity },
    { seq: Number.MAX_SAFE_INTEGER + 1 },
    { callId: original.callId },
    { callId: '' },
    { callId: '  ' },
    { callId: 'one\ntwo' },
    { scope: '' },
    { scope: 'other runtime' },
    { targetKey: 'other file' },
    { version: 'v2' },
    { argumentsKey: '{"limit":1}' },
    { text: original.text.replaceAll('\r\n', '\n') },
    { text: '相同开头\r\n其余不同' },
  ])('keeps both originals when the latest differs by %o', (change) => {
    const meter = vi.fn(estimate)
    expect(planDuplicate(original, { ...latest, ...change }, meter)).toBeUndefined()
    expect(meter).not.toHaveBeenCalled()
  })

  it.each([{ presented: false }, { protected: true }, { seq: -1 }, { seq: -0 }, { callId: ' ' }])('keeps the original when the older event is %o', (change) => {
    expect(planDuplicate({ ...original, ...change }, latest, estimate)).toBeUndefined()
  })

  it.each(['scope', 'targetKey', 'version', 'argumentsKey'] as const)('rejects matching but unknown %s', (field) => {
    expect(planDuplicate({ ...original, [field]: ' ' }, { ...latest, [field]: ' ' }, estimate)).toBeUndefined()
  })

  it('rejects the two adjacent pairs across a version change even with matching full text', () => {
    const middle = { ...original, seq: 20, callId: 'between', version: 'v2' }
    expect(planDuplicate(original, middle, estimate)).toBeUndefined()
    expect(planDuplicate(middle, latest, estimate)).toBeUndefined()
  })

  it('keeps the original when savings are unknown or nonpositive', () => {
    const short = 'short'
    expect(planDuplicate({ ...original, text: short }, { ...latest, text: short }, estimate)).toBeUndefined()
    expect(planDuplicate(original, latest, () => 1)).toBeUndefined()
    expect(planDuplicate(original, latest, () => Infinity)).toBeUndefined()
    expect(planDuplicate(original, latest, (text) => (text === original.text ? 100 : -1))).toBeUndefined()
    expect(planDuplicate(original, latest, (text) => (text === original.text ? 100 : NaN))).toBeUndefined()
    expect(
      planDuplicate(original, latest, () => {
        throw new Error('Meter unavailable')
      })
    ).toBeUndefined()
  })
})

function renderLog(count: number, failures: readonly number[] = [], passing = false): string {
  const numberedRows = Array.from({ length: count }, (_, index) => {
    const status = failures.includes(index + 1) ? 'result FAIL' : passing ? 'result PASS' : 'status idle'
    return `${index + 1}: log ${String(index + 70).padStart(4, '0')} ${status}`
  })
  return [
    '<path>/work/中𠮷e\u0301.log</path>',
    '<type>file</type>',
    '<content>',
    ...numberedRows,
    '',
    `(End of file - total ${count} lines)`,
    '</content>',
  ].join('\n')
}

const session: SessionKey = { id: 'fixture', createdAt: 1, version: 4, isSeeded: false, inheritedEventCount: 0 }

describe('structured read log excerpts', () => {
  it('retains head, tail and overlapping failure neighborhoods, with precise loss markers and original code-point spans', () => {
    const text = renderLog(30, [1, 12, 15, 30])
    const candidate = { ...original, text }
    const meter = vi.fn(estimate)
    const plan = planLogExcerpt(candidate, meter)!
    const rows = text.split('\n')
    const expectedChunks = [rows.slice(0, 6).join('\n') + '\n', rows.slice(12, 20).join('\n') + '\n', rows.slice(30).join('\n')]
    const gaps = ['[Contaxis: omitted 6 lines (4-9) from event #13.]\n', '[Contaxis: omitted 10 lines (18-27) from event #13.]\n']
    const retainedText = plan.retained.map((span) => readSourceSpan({ session, seq: original.seq, block: 0, text }, { session, span }))
    expect(retainedText).toEqual(expectedChunks)
    expect(plan.retained[0].start).toBe(0)
    expect(plan.retained[0].end).toBe([...expectedChunks[0]].length)
    expect(plan.retained.at(-1)?.end).toBe([...text].length)
    expect(plan.text).toBe(expectedChunks[0] + gaps[0] + expectedChunks[1] + gaps[1] + expectedChunks[2])
    expect(meter.mock.calls).toEqual([[text], [plan.text]])
    expect(plan.savedTokens).toBe(estimate(text) - estimate(plan.text))
  })

  it.each([false, true])('handles equal-length idle or passing logs (passing=%s)', (passing) => {
    const text = renderLog(1000, [500], passing)
    const excerpt = planLogExcerpt({ ...original, text }, estimate)!
    const keptRows = excerpt.text.split('\n').filter((row) => /^\d+: log /u.test(row))
    expect(keptRows.map((row) => Number(row.split(':')[0]))).toEqual([1, 2, 498, 499, 500, 501, 502, 999, 1000])
    expect(keptRows.filter((row) => row.endsWith('result FAIL'))).toEqual(['500: log 0569 result FAIL'])
    expect(excerpt.savedTokens).toBeGreaterThan(0)
  })

  it('keeps the complete log if every row is covered or the format has too few lines', () => {
    expect(planLogExcerpt({ ...original, text: renderLog(24, [3, 8, 13, 18, 23]) }, estimate)).toBeUndefined()
    expect(planLogExcerpt({ ...original, text: renderLog(19, [9]) }, estimate)).toBeUndefined()
  })

  it.each([
    ['truncated by line count', (text: string) => text.replace('(End of file - total 30 lines)', '(Showing lines 1-30 of 100. Use offset=31 to continue.)')],
    ['truncated by bytes', (text: string) => text.replace('(End of file - total 30 lines)', '(Output capped. Showing lines 1-30. Use offset=31 to continue.)')],
    ['truncated individual line', (text: string) => text.replace('10: log 0079 status idle', '10: log 0079 ... (line truncated to 10 chars)')],
    ['window starts after line 1', (text: string) => text.replace('1: log 0070 status idle\n', '')],
    ['wrong final count', (text: string) => text.replace('total 30 lines', 'total 31 lines')],
    ['skipped line number', (text: string) => text.replace('10: log 0079', '11: log 0079')],
    ['wrong type', (text: string) => text.replace('<type>file</type>', '<type>directory</type>')],
    ['undefined status', (text: string) => text.replace('status idle', 'result WARN')],
    ['variable width', (text: string) => text.replace('10: log 0079', '10: log 079')],
    ['nonconsecutive log counter', (text: string) => text.replace('10: log 0079', '10: log 0080')],
    ['wrapper has appended text', (text: string) => text + '\nunrelated result'],
    ['unknown envelope', (text: string) => text.replace('<content>\n', '')],
  ] as const)('retains unrecognized input with %s', (_label, change) => {
    const meter = vi.fn(estimate)
    expect(planLogExcerpt({ ...original, text: change(renderLog(30)) }, meter)).toBeUndefined()
    expect(meter).not.toHaveBeenCalled()
  })

  it('keeps protected, unpresented or unprofitable logs even with a recognized format', () => {
    const candidate = { ...original, text: renderLog(40) }
    expect(planLogExcerpt({ ...candidate, protected: true }, estimate)).toBeUndefined()
    expect(planLogExcerpt({ ...candidate, presented: false }, estimate)).toBeUndefined()
    expect(planLogExcerpt(candidate, () => 1)).toBeUndefined()
  })
})
