import { isTokenCount } from './budget'
import type { SourceSpan } from '../session/sources'

export interface PagingResult {
  readonly seq: number
  readonly text: string
  readonly required?: readonly SourceSpan[]
  /** Price the whole tool result with its original envelope and message wrapper. */
  readonly estimate: (text: string) => number
}

export interface ResultPage {
  readonly seq: number
  readonly text: string
  readonly tokens: number
  readonly retained: readonly SourceSpan[]
  readonly omitted: readonly SourceSpan[]
}

export type PagingPlan =
  | { readonly kind: 'paged'; readonly pages: readonly ResultPage[]; readonly savedTokens: number }
  | { readonly kind: 'keep' | 'blocked'; readonly reason: 'fits' | 'fixed-cost' | 'required-cost' | 'invalid' | 'no-saving' | 'cancelled' }

export function allocatePageTokens(available: number, needs: readonly number[]): number[] | undefined {
  if (!isTokenCount(available) || !needs.every(isTokenCount)) return undefined
  let remaining = available
  const shares = needs.map((need, index) => {
    const share = Math.min(need, Math.floor(remaining / (needs.length - index)))
    remaining -= share
    return share
  })
  for (const [index, need] of needs.entries()) {
    const extra = Math.min(remaining, need - shares[index])
    shares[index] += extra
    remaining -= extra
  }
  return shares
}

interface Interval {
  readonly start: number
  readonly end: number
}

function mergeRanges(ranges: readonly Interval[]): Interval[] {
  const merged: Interval[] = []
  for (const current of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = merged.at(-1)
    if (previous && current.start <= previous.end) {
      merged[merged.length - 1] = { start: previous.start, end: Math.max(previous.end, current.end) }
    } else merged.push(current)
  }
  return merged
}

/** Shared by the planner and durable provenance verification. All indexes are Unicode code points. */
export function renderResultPage(seq: number, points: readonly string[], retained: readonly SourceSpan[]): { text: string; omitted: SourceSpan[] } | undefined {
  if (!retained.length || retained[0].start !== 0 || retained.at(-1)?.end !== points.length) return undefined
  const parts: string[] = []
  const omitted: SourceSpan[] = []
  let end = 0
  for (const span of retained) {
    if (
      span.seq !== seq ||
      span.block !== 0 ||
      !isTokenCount(span.start) ||
      !isTokenCount(span.end) ||
      span.start < end ||
      span.end <= span.start ||
      span.end > points.length
    )
      return undefined
    if (span.start > end) {
      omitted.push({ seq, block: 0, start: end, end: span.start })
      parts.push(`\n[Contaxis: omitted. Continue with /contaxis recall #${seq} 0 [${end},${span.start})]\n`)
    }
    parts.push(points.slice(span.start, span.end).join(''))
    end = span.end
  }
  return { text: parts.join(''), omitted }
}

interface Prepared {
  readonly result: PagingResult
  readonly points: readonly string[]
  readonly required: readonly Interval[]
  readonly lines: readonly Interval[]
  readonly fullTokens: number
  readonly minimum: ResultPage
}

function render(result: PagingResult, points: readonly string[], ranges: readonly Interval[]): ResultPage | undefined {
  const retained = mergeRanges(ranges).map(({ start, end }) => ({ seq: result.seq, block: 0, start, end }))
  const rendered = renderResultPage(result.seq, points, retained)
  if (!rendered) return undefined
  const tokens = result.estimate(rendered.text)
  return isTokenCount(tokens) ? { seq: result.seq, retained, tokens, ...rendered } : undefined
}

function prepare(result: PagingResult): Prepared | undefined {
  const points = Array.from(result.text)
  const raw = result.text.split('\n')
  const count = raw.length - 6
  if (
    !isTokenCount(result.seq) ||
    count < 1 ||
    !/^<path>[^<>\r\n]+<\/path>$/u.test(raw[0]) ||
    raw[1] !== '<type>file</type>' ||
    raw[2] !== '<content>' ||
    raw.at(-3) !== '' ||
    raw.at(-2) !== `(End of file - total ${count} lines)` ||
    raw.at(-1) !== '</content>'
  )
    return undefined

  let offset = Array.from(raw.slice(0, 3).join('\n') + '\n').length
  const required: Interval[] = [{ start: 0, end: offset }]
  const lines: Interval[] = []
  for (let index = 0; index < count; index++) {
    const line = raw[index + 3]
    if (!line.startsWith(`${index + 1}: `) || /\.\.\. \(line truncated to \d+ chars\)$/u.test(line)) return undefined
    const end = offset + Array.from(line).length + 1
    const span = { start: offset, end }
    lines.push(span)
    // Preserve known diagnostic failure rows and any independently marked evidence.
    if (/\b(?:FAIL(?:ED|URE)?|ERROR|FATAL|PANIC|EXCEPTION)\b/iu.test(line)) required.push(span)
    if (index === 0 || index === count - 1) required.push({ start: offset, end: Math.min(end, offset + 80) })
    offset = end
  }
  required.push({ start: offset, end: points.length })
  for (const span of result.required ?? []) {
    if (
      span.seq !== result.seq ||
      span.block !== 0 ||
      !isTokenCount(span.start) ||
      !isTokenCount(span.end) ||
      span.start >= span.end ||
      span.end > points.length
    )
      return undefined
    for (const line of lines) if (line.start < span.end && line.end > span.start) required.push(line)
    required.push(span)
  }
  const fullTokens = result.estimate(result.text)
  const minimum = render(result, points, required)
  if (!isTokenCount(fullTokens) || !minimum) return undefined
  return {
    result,
    points,
    required,
    lines,
    fullTokens,
    minimum:
      minimum.tokens < fullTokens
        ? minimum
        : {
            seq: result.seq,
            text: result.text,
            tokens: fullTokens,
            retained: [{ seq: result.seq, block: 0, start: 0, end: points.length }],
            omitted: [],
          },
  }
}

function fill(prepared: Prepared, ceiling: number, signal?: AbortSignal): ResultPage {
  const { result, points, fullTokens, minimum, required, lines } = prepared
  if (fullTokens <= ceiling)
    return { seq: result.seq, text: result.text, tokens: fullTokens, retained: [{ seq: result.seq, block: 0, start: 0, end: points.length }], omitted: [] }
  let page = minimum
  const ranges = [...required]
  for (const line of lines) {
    if (signal?.aborted) break
    if (page.retained.some((span) => span.start <= line.start && span.end >= line.end)) continue
    const withLine = render(result, points, [...ranges, line])
    if (withLine && withLine.tokens <= ceiling) {
      ranges.push(line)
      page = withLine
      continue
    }
    // A long record may be continued at a Unicode code point. Keep ordinary rows intact.
    if (line.end - line.start <= 160) continue
    const prefix = page.retained.find((span) => span.start <= line.start && span.end > line.start)
    let low = Math.max(line.start + 1, (prefix?.end ?? line.start) + 1)
    let high = line.end - 1
    while (low <= high && !signal?.aborted) {
      const end = Math.floor((low + high) / 2)
      const fragment = { start: line.start, end }
      const candidate = render(result, points, [...ranges, fragment])
      if (candidate && candidate.tokens <= ceiling) {
        page = candidate
        low = end + 1
      } else high = end - 1
    }
    const end = page.retained.find((span) => span.start <= line.start && span.end > line.start)?.end
    if (end !== undefined) ranges.push({ start: line.start, end: Math.min(end, line.end) })
  }
  return page
}

/** Savings at the smallest verified rendering, including all protected lines and page markers. */
export function estimatePageSavings(results: readonly PagingResult[], signal?: AbortSignal): number | undefined {
  let savings = 0
  for (const result of results) {
    if (signal?.aborted) return undefined
    const prepared = prepare(result)
    if (!prepared) return undefined
    savings += prepared.fullTokens - prepared.minimum.tokens
  }
  if (isTokenCount(savings) && savings > 0) return savings
}

/** Solve one closed group in model call order, including all immovable conversation costs. */
export function planResultPages(budget: number, fixedTokens: number, results: readonly PagingResult[], signal?: AbortSignal): PagingPlan {
  if (signal?.aborted) return { kind: 'blocked', reason: 'cancelled' }
  if (!isTokenCount(budget) || !isTokenCount(fixedTokens) || new Set(results.map(({ seq }) => seq)).size !== results.length)
    return { kind: 'blocked', reason: 'invalid' }
  if (fixedTokens > budget) return { kind: 'blocked', reason: 'fixed-cost' }
  const prepared: Prepared[] = []
  for (const result of results) {
    const input = prepare(result)
    if (!input) return { kind: 'blocked', reason: 'invalid' }
    prepared.push(input)
  }
  const before = fixedTokens + prepared.reduce((total, candidate) => total + candidate.fullTokens, 0)
  if (!isTokenCount(before)) return { kind: 'blocked', reason: 'invalid' }
  if (before <= budget) return { kind: 'keep', reason: 'fits' }
  const minimum = fixedTokens + prepared.reduce((total, candidate) => total + candidate.minimum.tokens, 0)
  if (minimum > budget) return { kind: 'blocked', reason: 'required-cost' }

  const shares = allocatePageTokens(
    budget - minimum,
    prepared.map(({ fullTokens, minimum }) => fullTokens - minimum.tokens)
  )!
  const ceilings = prepared.map(({ minimum }, index) => minimum.tokens + shares[index])
  const pages = prepared.map((candidate, index) => fill(candidate, ceilings[index], signal))
  let remaining = budget - fixedTokens - pages.reduce((sum, page) => sum + page.tokens, 0)
  // Give slack left by the record boundaries another pass in call order.
  for (const [index, candidate] of prepared.entries()) {
    if (remaining <= 0 || !pages[index].omitted.length || signal?.aborted) continue
    const next = fill(candidate, pages[index].tokens + remaining, signal)
    if (next.tokens <= pages[index].tokens) continue
    remaining -= next.tokens - pages[index].tokens
    pages[index] = next
  }
  if (signal?.aborted) return { kind: 'blocked', reason: 'cancelled' }
  const actual = fixedTokens + pages.reduce((sum, page) => sum + page.tokens, 0)
  return actual <= budget && actual < before && pages.some(({ omitted }) => omitted.length)
    ? { kind: 'paged', pages, savedTokens: before - actual }
    : { kind: 'blocked', reason: 'no-saving' }
}
