import { sameSessionKey, type ScopedSourceSpan, type SessionKey, type SourceSpan } from '../session/sources'

export type MemoryKind = 'retention' | 'decision' | 'limitation' | 'unresolved' | 'counterevidence'
export type MemoryDuty = 'verbatim' | 'recoverable'

export interface MemoryScope {
  readonly object?: string
  readonly version?: string
  readonly purpose?: string
  readonly platform?: string
}

export interface MemoryReason {
  readonly kind: MemoryKind
  readonly basis: SourceSpan
  /** Separates independent obligations sharing one evidence block. */
  readonly subject?: string
  readonly duty: MemoryDuty
  readonly scope?: MemoryScope
  readonly since: number
  /** Exclusive end with its own evidence, when a single reason was released. */
  readonly ended?: { readonly at: number; readonly basis: SourceSpan }
}

export interface MemoryEntry {
  readonly source: ScopedSourceSpan
  readonly reasons: readonly MemoryReason[]
  readonly lastUse?: SourceSpan
}

export function sameMemorySpan(a: SourceSpan, b: SourceSpan): boolean {
  return a.seq === b.seq && a.block === b.block && a.start === b.start && a.end === b.end
}

export function sameMemorySource(a: ScopedSourceSpan, b: ScopedSourceSpan): boolean {
  return sameSessionKey(a.session, b.session) && sameMemorySpan(a.span, b.span)
}

function sameReason(a: MemoryReason, b: Pick<MemoryReason, 'kind' | 'basis' | 'subject'>): boolean {
  return a.kind === b.kind && a.subject === b.subject && sameMemorySpan(a.basis, b.basis)
}

export function addMemoryReason(entries: readonly MemoryEntry[], source: ScopedSourceSpan, reason: MemoryReason): readonly MemoryEntry[] {
  const entry = entries.find((item) => sameMemorySource(item.source, source))
  if (!entry) return [...entries, { source, reasons: [reason] }]
  if (entry.reasons.some((prior) => sameReason(prior, reason))) return entries
  return entries.map((item) => (item === entry ? { ...item, reasons: [...item.reasons, reason] } : item))
}

export function endMemoryReason(
  entries: readonly MemoryEntry[],
  source: ScopedSourceSpan,
  reason: Pick<MemoryReason, 'kind' | 'basis' | 'subject'>,
  ended: NonNullable<MemoryReason['ended']>
): readonly MemoryEntry[] {
  const entry = entries.find((item) => sameMemorySource(item.source, source))
  const prior = entry?.reasons.find((item) => sameReason(item, reason))
  if (!entry || !prior || prior.ended || ended.at <= prior.since || ended.basis.seq !== ended.at) return entries
  const updated = { ...entry, reasons: entry.reasons.map((item) => (item === prior ? { ...item, ended } : item)) }
  return entries.map((item) => (item === entry ? updated : item))
}

/** The caller supplies a committed independent reference, with target already verified. */
export function recordMemoryUse(
  entries: readonly MemoryEntry[],
  source: ScopedSourceSpan,
  use: { readonly session: SessionKey; readonly basis: SourceSpan; readonly kind: 'reference' | 'delivery' | 'query' }
): readonly MemoryEntry[] {
  if (use.kind !== 'reference' || !sameSessionKey(use.session, source.session) || use.basis.seq <= source.span.seq) return entries
  const entry = entries.find((item) => sameMemorySource(item.source, source))
  if (!entry || (entry.lastUse && use.basis.seq <= entry.lastUse.seq)) return entries
  return entries.map((item) => (item === entry ? { ...item, lastUse: use.basis } : item))
}

export function activeMemoryReasons(entry: MemoryEntry, at: number): readonly MemoryReason[] {
  return entry.reasons.filter(({ since, ended }) => since <= at && (ended === undefined || at < ended.at))
}
