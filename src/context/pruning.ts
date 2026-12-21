import type { SourceSpan } from '../session/sources'

/** One original, complete, recoverable text block from a successful direct read. */
export interface ReadCandidate {
  readonly seq: number
  readonly callId: string
  readonly scope: string
  readonly targetKey: string
  readonly version: string
  readonly argumentsKey: string
  readonly text: string
  readonly presented: boolean
  readonly protected: boolean
}

interface Replacement {
  readonly text: string
  readonly savedTokens: number
}

const comparableKeys = ['scope', 'targetKey', 'version', 'argumentsKey'] as const
const minimumLogLines = 20
const envelopeHeaderLines = 3
const envelopeFooterLines = 3
const edgeLines = 2
const failureContext = 2

function isKnown(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function hasIdentity(candidate: ReadCandidate): boolean {
  return (
    Number.isSafeInteger(candidate.seq) &&
    candidate.seq >= 0 &&
    !Object.is(candidate.seq, -0) &&
    typeof candidate.callId === 'string' &&
    /^[^\s\p{Cc}]+$/u.test(candidate.callId) &&
    comparableKeys.every((key) => isKnown(candidate[key]))
  )
}

function canReplace(candidate: ReadCandidate): boolean {
  return candidate.presented === true && candidate.protected === false && hasIdentity(candidate) && isKnown(candidate.text)
}

function estimateReplacement(original: string, text: string, estimate: (text: string) => number): Replacement | undefined {
  let before: number
  let after: number
  try {
    before = estimate(original)
    after = estimate(text)
  } catch {
    return undefined
  }
  if (Number.isFinite(before) && Number.isFinite(after) && after >= 0 && before > after) {
    return { text, savedTokens: before - after }
  }
}

/**
 * Compare adjacent reads in one verified segment. The caller must split at failures, scope
 * or version changes, and unknown reads, and protect any representative referenced by an older result.
 * The estimator measures the entire original tool result with the supplied text substituted.
 */
export function planDuplicate(older: ReadCandidate, latest: ReadCandidate, estimate: (text: string) => number): Replacement | undefined {
  if (
    !canReplace(older) ||
    !hasIdentity(latest) ||
    older.seq >= latest.seq ||
    older.callId === latest.callId ||
    comparableKeys.some((key) => older[key] !== latest[key]) ||
    older.text !== latest.text
  ) {
    return undefined
  }

  const text = `[Contaxis: duplicate read result. Original event #${older.seq}; identical full result at event #${latest.seq}.]`
  return estimateReplacement(older.text, text, estimate)
}

/**
 * Recognize the complete DSH read envelope and the fixed-width log records in design/replay.py.
 * A consistent record format lets us distinguish idle and passing rows from every failure row.
 */
function logFailures(lines: readonly string[]): number[] | undefined {
  const count = lines.length - envelopeHeaderLines - envelopeFooterLines
  if (
    count < minimumLogLines ||
    !/^<path>[^<>\r\n]+<\/path>$/u.test(lines[0]) ||
    lines[1] !== '<type>file</type>' ||
    lines[2] !== '<content>' ||
    lines.at(-3) !== '' ||
    lines.at(-2) !== `(End of file - total ${count} lines)` ||
    lines.at(-1) !== '</content>'
  ) {
    return undefined
  }

  const failures: number[] = []
  let width = 0
  let previous = 0
  for (let index = 0; index < count; index += 1) {
    const row = lines[index + envelopeHeaderLines]
    const prefix = `${index + 1}: `
    if (!row.startsWith(prefix)) return undefined
    const record = /^log ([0-9]+) (status idle|result PASS|result FAIL)$/u.exec(row.slice(prefix.length))
    if (!record) return undefined

    const [, digits, status] = record
    const number = Number(digits)
    if (!Number.isSafeInteger(number) || (index > 0 && (digits.length !== width || number !== previous + 1))) return undefined
    width = digits.length
    previous = number
    if (status === 'result FAIL') failures.push(index)
  }
  return failures
}

/**
 * Excerpt an already presented, unprotected read of a recognized log. Retained spans
 * identify exact chunks of the original tool-text block, including retained envelope text.
 */
export function planLogExcerpt(
  original: ReadCandidate,
  estimate: (text: string) => number,
  required: readonly SourceSpan[] = []
): { readonly text: string; readonly savedTokens: number; readonly retained: readonly SourceSpan[] } | undefined {
  if (!canReplace(original)) return undefined
  const excerpt = renderLogExcerpt(original.seq, original.text, required)
  if (!excerpt) return undefined
  const replacement = estimateReplacement(original.text, excerpt.text, estimate)
  if (replacement) return { ...replacement, retained: excerpt.retained }
}

/** Verify a persisted M2 excerpt using its original text and claimed retained lines. */
export function matchesLogExcerpt(seq: number, original: string, retained: readonly SourceSpan[], excerpt: string): boolean {
  const rendered = renderLogExcerpt(seq, original, retained)
  return (
    rendered?.text === excerpt &&
    rendered.retained.length === retained.length &&
    rendered.retained.every(({ start, end }, index) => retained[index].start === start && retained[index].end === end)
  )
}

function renderLogExcerpt(
  seq: number,
  original: string,
  required: readonly SourceSpan[]
): { readonly text: string; readonly retained: readonly SourceSpan[] } | undefined {
  const lines = original.split('\n')
  const failures = logFailures(lines)
  if (!failures) return undefined

  const bodyEnd = lines.length - envelopeFooterLines
  const keep = lines.map((_, index) => index < envelopeHeaderLines + edgeLines || index >= bodyEnd - edgeLines)
  for (const failure of failures) {
    const line = failure + envelopeHeaderLines
    keep.fill(true, Math.max(envelopeHeaderLines, line - failureContext), Math.min(bodyEnd, line + failureContext + 1))
  }
  if (required.length) {
    const length = Array.from(original).length
    if (
      required.some(
        ({ seq: source, block, start, end }) =>
          source !== seq || block !== 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > length
      )
    )
      return undefined
    let offset = 0
    for (const [index, line] of lines.entries()) {
      const end = offset + Array.from(line).length + Number(index + 1 < lines.length)
      if (required.some((span) => span.start < end && offset < span.end)) keep[index] = true
      offset = end
    }
  }
  if (keep.every(Boolean)) return undefined

  const retained: SourceSpan[] = []
  const parts: string[] = []
  let offset = 0
  for (let start = 0; start < lines.length;) {
    const kept = keep[start]
    let end = start + 1
    while (end < lines.length && keep[end] === kept) end += 1
    const chunk = lines.slice(start, end).join('\n') + (end < lines.length ? '\n' : '')
    const endOffset = offset + Array.from(chunk).length
    if (kept) {
      parts.push(chunk)
      retained.push({ seq, block: 0, start: offset, end: endOffset })
    } else {
      const firstLine = start - envelopeHeaderLines + 1
      const lastLine = end - envelopeHeaderLines
      parts.push(`[Contaxis: omitted ${end - start} lines (${firstLine}-${lastLine}) from event #${seq}.]\n`)
    }
    offset = endOffset
    start = end
  }

  return { text: parts.join(''), retained }
}
