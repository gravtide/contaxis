export interface SessionKey {
  readonly id: string
  readonly createdAt: number
  readonly version: number
  readonly cwd?: string
  readonly isSeeded: boolean
  readonly inheritedEventCount: number
}

export interface SourceSpan {
  readonly seq: number
  readonly block: number
  readonly start: number
  readonly end: number
}

export interface ScopedSourceSpan {
  readonly session: SessionKey
  readonly span: SourceSpan
}

export interface SourceBlock {
  readonly session: SessionKey
  readonly seq: number
  readonly block: number
  readonly text: string
}

export function sameSessionKey(left: SessionKey, right: SessionKey): boolean {
  return (
    left.id === right.id &&
    left.createdAt === right.createdAt &&
    left.version === right.version &&
    left.cwd === right.cwd &&
    left.isSeeded === right.isSeeded &&
    left.inheritedEventCount === right.inheritedEventCount
  )
}

function isPosition(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function hasValidPositions({ seq, block, start, end }: SourceSpan): boolean {
  return isPosition(seq) && isPosition(block) && isPosition(start) && isPosition(end) && start <= end
}

function locateSourceSpan(source: SourceBlock, reference: ScopedSourceSpan): { startOffset: number; endOffset: number } | undefined {
  const { span, session } = reference
  if (!sameSessionKey(source.session, session) || source.seq !== span.seq || source.block !== span.block || !hasValidPositions(span)) {
    return undefined
  }

  let position = 0
  let offset = 0
  let startOffset = 0
  for (const codePoint of source.text) {
    if (position === span.end) break
    offset += codePoint.length
    position += 1
    if (position === span.start) startOffset = offset
  }

  if (position === span.end) return { startOffset, endOffset: offset }
}

export function validateSourceSpan(source: SourceBlock, reference: ScopedSourceSpan): boolean {
  return locateSourceSpan(source, reference) !== undefined
}

export function readSourceSpan(source: SourceBlock, reference: ScopedSourceSpan): string | undefined {
  const offsets = locateSourceSpan(source, reference)
  if (offsets) return source.text.slice(offsets.startOffset, offsets.endOffset)
}

/** Union of verified spans for one session, ordered by event, block, and start. */
export function mergeSourceSpans(session: SessionKey, verified: readonly ScopedSourceSpan[]): SourceSpan[] {
  const spans = verified
    .filter(({ session: owner, span }) => sameSessionKey(session, owner) && hasValidPositions(span) && span.start < span.end)
    .map(({ span }) => span)
    .sort((left, right) => left.seq - right.seq || left.block - right.block || left.start - right.start)

  const merged: SourceSpan[] = []
  for (const span of spans) {
    const previous = merged.at(-1)
    if (previous && previous.seq === span.seq && previous.block === span.block && span.start <= previous.end) {
      if (span.end > previous.end) merged[merged.length - 1] = { ...previous, end: span.end }
    } else {
      merged.push(span)
    }
  }
  return merged
}

/** Subtract verified coverage from a target already checked against its source block. */
export function subtractSourceSpans(target: ScopedSourceSpan, verified: readonly ScopedSourceSpan[]): SourceSpan[] | undefined {
  const { session, span } = target
  const { seq, block, start, end } = span
  if (!hasValidPositions(span)) return undefined
  if (start === end) return []

  const coverage = mergeSourceSpans(
    session,
    verified.filter(({ span }) => span.seq === seq && span.block === block)
  )

  const missing: SourceSpan[] = []
  let cursor = start
  for (const span of coverage) {
    if (span.end <= cursor) continue
    if (span.start >= end) break
    if (span.start > cursor) missing.push({ seq, block, start: cursor, end: span.start })
    cursor = Math.max(cursor, span.end)
    if (cursor >= end) break
  }

  if (cursor < end) missing.push({ seq, block, start: cursor, end })
  return missing
}
