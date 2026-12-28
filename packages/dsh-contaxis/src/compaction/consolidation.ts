import { projectDecisionEffects } from '../session/decisions'
import type { SourceSpan } from '../session/sources'
import {
  compileHandoff,
  handoffRevisions,
  handoffSegments,
  handoffSourceKey,
  packHandoff,
  rebuildHandoff,
  sameHandoffEffects,
  sameHandoffQuestionStates,
  sameHandoffRevisions,
  verifyHandoff,
  type CompiledHandoff,
  type HandoffManifest,
  type HandoffSource,
} from './handoff'
import { questionTimeline, verifiedQuestion } from './handoff-tool'

export interface HistoricalHandoff {
  /** Visible checkpoint node, in surface order. The host verifies its replacement lineage. */
  readonly seq: number
  readonly text: string
  readonly rawOutput: unknown
  readonly sources: readonly HandoffSource[]
}

interface VerifiedSegment {
  readonly seq: number
  readonly text: string
  readonly manifest: HandoffManifest
}

export interface VerifiedHandoffHistory {
  readonly segments: readonly VerifiedSegment[]
  readonly sources: readonly HandoffSource[]
}

export function verifyHandoffHistory(history: readonly HistoricalHandoff[]): VerifiedHandoffHistory | undefined {
  const segments: VerifiedSegment[] = []
  const nodes = new Set<number>()
  const sourceKeys = new Set<string>()
  const sources: HandoffSource[] = []
  for (const { seq, text, rawOutput, sources: originals } of history) {
    if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0) || nodes.has(seq)) return undefined
    const manifest = verifyHandoff(text, rawOutput, originals)
    if (!manifest) return undefined
    for (const source of originals) {
      const key = handoffSourceKey(source)
      if (source.seq >= seq || sourceKeys.has(key)) return undefined
      sourceKeys.add(key)
      sources.push(source)
    }
    nodes.add(seq)
    segments.push({ seq, text, manifest })
  }
  return { segments, sources }
}

export interface HandoffAlternative {
  readonly kind: 'append' | 'pack' | 'combine' | 'rebuild' | 'compact'
  readonly value: CompiledHandoff
}

/** A successor must be in the same durable replacement before its predecessor is rewritten. */
export function canSeparateHandoffSources(exiting: readonly HandoffSource[], retained: readonly HandoffSource[]): boolean {
  if (!retained.length) return true
  const scope = [...exiting, ...retained]
  const timeline = questionTimeline(scope)
  if (!timeline) return false
  const exitingKeys = new Set(exiting.map(handoffSourceKey))
  const retainedKeys = new Set(retained.map(handoffSourceKey))
  if (retainedKeys.size + exitingKeys.size !== new Set(scope.map(handoffSourceKey)).size) return false
  const crosses = (previous: Pick<SourceSpan, 'seq' | 'block'>, current: Pick<SourceSpan, 'seq' | 'block'>) =>
    exitingKeys.has(handoffSourceKey(previous)) && retainedKeys.has(handoffSourceKey(current))
  for (const [call, pending] of timeline.pending) {
    const reply = timeline.settled.get(call)
    if (reply && crosses(pending, reply)) return false
  }
  if (handoffRevisions(scope, false).revisions.some(({ previous, current }) => crosses(previous, current))) return false
  const full = projectDecisionEffects(scope, true)
  if (full.effects.some((effect) => 'endedBy' in effect && crosses(effect.value, effect.endedBy))) return false
  const prior = projectDecisionEffects(exiting, true)
  if (
    !sameHandoffEffects(
      prior.effects,
      full.effects.filter(({ value }) => exitingKeys.has(handoffSourceKey(value)))
    )
  )
    return false
  return sameHandoffQuestionStates(
    prior.questions,
    full.questions.filter(({ source }) => exitingKeys.has(handoffSourceKey(source)))
  )
}

/** Interior history keeps both its earlier context and its later successors visible. */
export function canIsolateHandoffSources(earlier: readonly HandoffSource[], exiting: readonly HandoffSource[], later: readonly HandoffSource[]): boolean {
  const all = [...earlier, ...exiting, ...later]
  const keys = new Set(all.map(handoffSourceKey))
  if (keys.size !== all.length) return false
  const selected = new Set(exiting.map(handoffSourceKey))
  const exits = (span: Pick<SourceSpan, 'seq' | 'block'>) => selected.has(handoffSourceKey(span))
  const across = (before: Pick<SourceSpan, 'seq' | 'block'>, after: Pick<SourceSpan, 'seq' | 'block'>) => exits(before) !== exits(after)
  const timeline = questionTimeline(all)
  if (!timeline) return false
  for (const [call, pending] of timeline.pending) {
    const reply = timeline.settled.get(call)
    if (reply && across(pending, reply)) return false
  }
  if (handoffRevisions(all, false).revisions.some(({ previous, current }) => across(previous, current))) return false
  const full = projectDecisionEffects(all, true)
  if (full.effects.some((effect) => 'endedBy' in effect && across(effect.value, effect.endedBy))) return false
  const local = projectDecisionEffects(exiting, true)
  return (
    sameHandoffEffects(
      local.effects,
      full.effects.filter(({ value }) => exits(value))
    ) &&
    sameHandoffQuestionStates(
      local.questions,
      full.questions.filter(({ source }) => exits(source))
    )
  )
}

/**
 * A late reply that exits while its pending question stays anchored outside the cut
 * would split one settled question across the boundary. A pending result that is not
 * on the surface needs retained checkpoint evidence or an exiting copy; otherwise the
 * carrier is unknown and the cut stays refused.
 */
export function crossesQuestionAnchor(
  exiting: readonly HandoffSource[],
  retained: readonly HandoffSource[],
  surface: ReadonlySet<number>,
  removed: ReadonlySet<number>
): boolean {
  const pendingKeys = (sources: readonly HandoffSource[]) => {
    const keys = new Set<string>()
    for (const source of sources) {
      if (!source.question) continue
      const evidence = verifiedQuestion(source)
      if (evidence?.form === 'pending') keys.add(questionCallKey(evidence))
    }
    return keys
  }
  const anchored = pendingKeys(retained)
  const local = pendingKeys(exiting)
  for (const source of exiting) {
    if (!source.question) continue
    const evidence = verifiedQuestion(source)
    if (evidence?.form !== 'late') continue
    const key = questionCallKey(evidence)
    if (anchored.has(key)) return true
    if (surface.has(evidence.resultSeq)) {
      if (!removed.has(evidence.resultSeq) || !local.has(key)) return true
    } else if (!local.has(key)) return true
  }
  return false
}

function questionCallKey(evidence: { callId: string; callSeq: number; resultSeq: number }) {
  return `${evidence.callId}\u0000${evidence.callSeq}\u0000${evidence.resultSeq}`
}

/** Ordered choices for one newly exiting region. All content is replayed from original blocks. */
export function* consolidateHandoffs(
  history: VerifiedHandoffHistory,
  fresh: readonly HandoffSource[],
  replaceCount: number,
  retained: readonly HandoffSource[] = [],
  required: readonly SourceSpan[] = []
): Generator<HandoffAlternative> {
  const prior = history.segments.slice(0, replaceCount)
  const priorSize = prior.reduce((count, segment) => count + segment.manifest.sources.length, 0)
  // The common history contract is a leading prefix followed by the new region.
  if (fresh.length && prior.length !== history.segments.length) return
  if (replaceCount < 1 || prior.length !== replaceCount) return

  const sources = [...history.sources.slice(0, priorSize), ...fresh]
  const tail = [...history.sources.slice(priorSize), ...retained]
  const before = [...sources, ...tail]
  if (new Set(before.map(handoffSourceKey)).size !== before.length || !canSeparateHandoffSources(sources, tail)) return
  const timeline = questionTimeline(sources)
  if (!timeline) return
  const freshSources = new Set(fresh)
  const hasCrossSegmentReply = [...timeline.pending].some(([call, pending]) => {
    const reply = timeline.settled.get(call)
    return reply && !freshSources.has(pending) && freshSources.has(reply)
  })
  if (!fresh.length && required.length) return
  const projection = projectDecisionEffects(sources, true)
  const { revisions } = projection
  const segment = compileHandoff({ sources: fresh, required })
  if (fresh.length && !segment) return
  const local = [...prior.map(({ manifest }) => manifest), ...(segment ? [segment.manifest] : [])]
  const localQuestions = []
  let start = 0
  for (const manifest of local) {
    const end = start + manifest.sources.length
    localQuestions.push(...projectDecisionEffects(sources.slice(start, end), true).questions)
    start = end
  }
  const canReuse =
    !hasCrossSegmentReply &&
    sameHandoffRevisions(
      revisions,
      local.flatMap(({ revisions }) => revisions)
    ) &&
    sameHandoffEffects(
      projection.effects,
      local.flatMap((manifest) => ('effects' in manifest ? manifest.effects : []))
    ) &&
    sameHandoffQuestionStates(projection.questions, localQuestions)
  if (canReuse && segment) yield { kind: 'append', value: segment }
  const rendered = new Set<string>()
  if (canReuse && local.length >= 2) {
    const sections = []
    let offset = 0
    for (const manifest of local) {
      sections.push(...handoffSegments(manifest).map((part) => ({ ...part, end: offset + part.end })))
      offset += manifest.sources.length
    }
    for (const kind of ['pack', 'combine'] as const) {
      const value = packHandoff(sources, sections, kind)
      if (kind === 'pack' && value?.text !== [...prior.map(({ text }) => text), ...(segment ? [segment.text] : [])].join('\n')) continue
      if (value && !rendered.has(value.text)) {
        rendered.add(value.text)
        yield { kind, value }
      }
    }
  }

  const locked = local.flatMap((manifest) => manifest.required)
  for (const kind of ['rebuild', 'compact'] as const) {
    const value = rebuildHandoff({ sources, required: locked }, kind)
    if (value && !rendered.has(value.text) && sameHandoffRevisions(revisions, value.manifest.revisions)) {
      rendered.add(value.text)
      yield { kind, value }
    }
  }
}
