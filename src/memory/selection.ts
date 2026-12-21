import { sameSessionKey, subtractSourceSpans, type ScopedSourceSpan, type SessionKey, type SourceSpan } from '../session/sources'
import { activeMemoryReasons, sameMemorySource, type MemoryEntry, type MemoryScope } from './obligations'

const scopeKeys = ['object', 'version', 'purpose', 'platform'] as const

export interface MemoryCandidate {
  readonly entry: MemoryEntry
  /** Authorized search text from the original, fetched as needed. */
  readonly text: string
  /** Omitted when no recoverability proof was supplied. */
  readonly recoverable?: boolean
}

export interface MemoryRequest {
  readonly session: SessionKey
  readonly at: number
  readonly scope?: MemoryScope
  readonly query?: string
  readonly exact?: readonly ScopedSourceSpan[]
  readonly related?: readonly ScopedSourceSpan[]
  readonly visible: readonly ScopedSourceSpan[]
}

export interface MemoryMatch extends MemoryCandidate {
  readonly age: number
  readonly idle: number
  readonly importance: 'required' | 'supported' | 'historical'
  readonly relevance: 'exact' | 'related' | 'text' | 'unknown'
  readonly matchedTerms: readonly string[]
  readonly coverage?: number
  readonly missing: readonly SourceSpan[]
}

function terms(text: string): Set<string> {
  const found = new Set<string>()
  for (const [term] of text.matchAll(/\p{Script=Han}+|[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/gu)) {
    if (/^\p{Script=Han}/u.test(term)) {
      const points = Array.from(term)
      for (let i = 1; i < points.length; i++) found.add(points[i - 1] + points[i])
    } else {
      // Exact locators are matched separately. Preserve the case of identifiers.
      found.add(/[-_\d]/u.test(term) ? term : term.toLowerCase())
    }
  }
  return found
}

function applies(reason: MemoryScope | undefined, request: MemoryScope | undefined): boolean {
  return scopeKeys.every((key) => reason?.[key] === undefined || reason[key] === request?.[key])
}

function compatible(reason: MemoryScope | undefined, request: MemoryScope | undefined): boolean {
  return scopeKeys.every((key) => reason?.[key] === undefined || request?.[key] === undefined || reason[key] === request[key])
}

const priority = { exact: 0, related: 1, text: 2, unknown: 3 } as const
const importancePriority = { required: 0, supported: 1, historical: 2 } as const

/** Rank independently by explicit relationship, evidence obligations, coverage and recency. */
export function rankMemory(candidates: readonly MemoryCandidate[], request: MemoryRequest): MemoryMatch[] {
  const query = terms(request.query ?? '')
  const matches: MemoryMatch[] = []
  for (const candidate of candidates) {
    const { entry, text } = candidate
    if (!sameSessionKey(entry.source.session, request.session) || entry.source.span.seq > request.at) continue
    const reasons = activeMemoryReasons(entry, request.at)
    const exact = request.exact?.some((source) => sameMemorySource(source, entry.source)) === true
    const related = request.related?.some((source) => sameMemorySource(source, entry.source)) === true
    if (!exact && !entry.reasons.some(({ scope }) => compatible(scope, request.scope))) continue
    const active = reasons.filter(({ scope }) => applies(scope, request.scope))
    const importance = exact || active.some(({ duty }) => duty === 'verbatim') ? 'required' : active.length ? 'supported' : 'historical'
    const words = terms(text)
    const matchedTerms = [...query].filter((term) => words.has(term))
    const relevance = exact ? 'exact' : related ? 'related' : matchedTerms.length ? 'text' : 'unknown'
    const missing = subtractSourceSpans(entry.source, request.visible)
    if (!missing) continue
    const lastUse = entry.lastUse && entry.lastUse.seq <= request.at ? entry.lastUse.seq : entry.source.span.seq
    matches.push({
      ...candidate,
      age: request.at - entry.source.span.seq,
      idle: request.at - lastUse,
      importance,
      relevance,
      matchedTerms,
      ...(query.size ? { coverage: matchedTerms.length / query.size } : {}),
      missing,
    })
  }
  return matches.sort(
    (a, b) =>
      importancePriority[a.importance] - importancePriority[b.importance] ||
      priority[a.relevance] - priority[b.relevance] ||
      (b.coverage ?? 0) - (a.coverage ?? 0) ||
      a.idle - b.idle ||
      a.entry.source.span.seq - b.entry.source.span.seq ||
      a.entry.source.span.block - b.entry.source.span.block ||
      a.entry.source.span.start - b.entry.source.span.start
  )
}
