import { describe, expect, it } from 'vitest'
import { allocatePageTokens, planResultPages, renderResultPage, type PagingResult } from '../../../src/context/paging'

function envelope(rows: readonly string[]) {
  return [
    '<path>/fixture/𠮷.txt</path>',
    '<type>file</type>',
    '<content>',
    ...rows.map((row, index) => `${index + 1}: ${row}`),
    '',
    `(End of file - total ${rows.length} lines)`,
    '</content>',
  ].join('\n')
}

const price = (text: string) => 4 + Math.ceil(text.length / 4)
const result = (seq: number, rows: readonly string[]): PagingResult => ({ seq, text: envelope(rows), estimate: price })
const rows = Array.from({ length: 52 }, (_, index) => `quiet row ${index + 1}: ${'idle '.repeat(12)}`)

describe('closed-group pagination budget', () => {
  it('allocates 400 each for two 500-token needs after 200 fixed tokens in a 1000-token budget', () => {
    expect(allocatePageTokens(1000 - 200, [500, 500])).toEqual([400, 400])
    expect(allocatePageTokens(801, [500, 500])).toEqual([400, 401])
    expect(allocatePageTokens(800, [500, 100])).toEqual([500, 100])
    expect(allocatePageTokens(800, [100, 500])).toEqual([100, 500])
    expect(allocatePageTokens(999, [1000, 100, 1000])).toEqual([333, 100, 566])
    expect(allocatePageTokens(500, [Infinity])).toBeUndefined()
  })

  it('charges the rendering, retains identified evidence and reconstructs only its exact code-point ranges', () => {
    const marked = rows.map((row, index) => (index === 21 ? 'uniquely required 🧭 proof' : index === 37 ? 'Explicit ERROR evidence' : row))
    const input = result(15, marked)
    const prefix = Array.from(input.text.slice(0, input.text.indexOf('🧭'))).length
    const plan = planResultPages(700, 200, [{ ...input, required: [{ seq: 15, block: 0, start: prefix, end: prefix + 1 }] }])
    expect(plan.kind).toBe('paged')
    if (plan.kind !== 'paged') return
    const [page] = plan.pages
    const points = Array.from(input.text)
    expect(page.text).toContain(marked[0])
    expect(page.text).toContain(marked.at(-1))
    expect(page.text).toContain('22: uniquely required 🧭 proof')
    expect(page.text).toContain('38: Explicit ERROR evidence')
    expect(page.tokens + 200).toBeLessThanOrEqual(700)
    expect(plan.savedTokens).toBe(price(input.text) - page.tokens)
    expect(renderResultPage(15, points, page.retained)).toEqual({ text: page.text, omitted: page.omitted })
    expect(page.omitted.every(({ start, end }) => page.text.includes(`/contaxis recall #15 0 [${start},${end})`))).toBe(true)
    expect([...page.retained, ...page.omitted].reduce((sum, { start, end }) => sum + end - start, 0)).toBe(points.length)
  })

  it('can divide a long record at a whole code point', () => {
    const original = result(9, ['𠮷'.repeat(1500)])
    const plan = planResultPages(310, 20, [original])
    expect(plan.kind).toBe('paged')
    if (plan.kind !== 'paged') return
    expect(plan.pages[0].retained[0].end).toBeGreaterThan(120)
    expect(plan.pages[0].text).not.toMatch(/[\uD800-\uDFFF]/u)
    expect(plan.pages[0].tokens).toBeLessThanOrEqual(290)
  })

  it('keeps a fitting view and refuses nonpositive or unverifiable rendering', () => {
    const original = result(9, rows)
    expect(planResultPages(5000, 200, [original])).toEqual({ kind: 'keep', reason: 'fits' })
    expect(planResultPages(200, 201, [original])).toEqual({ kind: 'blocked', reason: 'fixed-cost' })
    expect(planResultPages(205, 200, [original])).toEqual({ kind: 'blocked', reason: 'required-cost' })
    expect(planResultPages(700, 200, [{ ...original, text: original.text.replace('52: quiet', '53: quiet') }])).toEqual({ kind: 'blocked', reason: 'invalid' })
    expect(planResultPages(700, 200, [{ ...original, required: [{ seq: 9, block: 1, start: 0, end: 1 }] }])).toEqual({ kind: 'blocked', reason: 'invalid' })
    const abort = new AbortController()
    abort.abort()
    expect(planResultPages(700, 200, [original], abort.signal)).toEqual({ kind: 'blocked', reason: 'cancelled' })
  })
})
