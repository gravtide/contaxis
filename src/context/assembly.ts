import { compileHandoff, handoffRevisions, handoffSourceKey, sameHandoffRevisions, type CompiledHandoff, type HandoffSource } from '../compaction/handoff'
import { canSeparateHandoffSources, consolidateHandoffs, verifyHandoffHistory, type HistoricalHandoff } from '../compaction/consolidation'
import type { PressureDecision } from '../compaction/pressure'
import { selectSafeCut, type CompiledCut, type SafeCut } from '../compaction/selection'
import { requiredToolSpans } from '../recovery/evidence'
import type { SourceSpan } from '../session/sources'
import { isTokenCount, type ContextBudget } from './budget'

export { canSeparateHandoffSources } from '../compaction/consolidation'

/** A tool failure keeps its original role and body even when its format is unknown. */
export function compileCapacityHandoff(sources: readonly HandoffSource[], locked: readonly SourceSpan[] = []): CompiledHandoff | undefined {
  if (sources.some(({ role, isError }) => role === 'tool' && isError !== false)) return undefined
  const required = locked
  if (requiredToolSpans(sources, required).length) return undefined
  return compileHandoff({ sources, required })
}

export interface CapacityAssembly {
  readonly budget: ContextBudget
  readonly pressure: PressureDecision
  readonly cuts: readonly SafeCut[]
  /** Per-node prices in current surface order when history is supplied. */
  readonly prices: ReadonlyMap<number, number>
  readonly signal: AbortSignal
  /** Leading checkpoints at the cut start, with originals already read through the host. */
  readonly history?: readonly HistoricalHandoff[]
  /** Committed original material following every proposed cut. */
  readonly retainedSources?: readonly HandoffSource[]
  /** Host guards on the actual exit range, including checks on retained representatives. */
  validateCut?(cut: SafeCut): boolean | Promise<boolean>
  /** Read original nodes. With validateCut, may be asked for only the uncached suffix. */
  readSources(cut: SafeCut): Promise<readonly HandoffSource[] | undefined>
  priceHandoff(text: string): number
  isCurrent(): boolean
}

function exitSuffix(cut: SafeCut, count: number, order: readonly number[]): SafeCut | undefined {
  const removed = cut.removed.slice(count)
  if (!removed.length) return undefined
  const remaining = new Set([...cut.retained, ...cut.removed.slice(0, count)])
  return { ...cut, startSeq: removed[0], removedCount: removed.length, removed, retained: order.filter((seq) => remaining.has(seq)) }
}

/** Compare each verified handoff against the full input under one measured budget. */
export async function assembleCapacityCut({
  budget,
  pressure,
  cuts,
  prices,
  signal,
  history,
  retainedSources,
  validateCut,
  readSources,
  priceHandoff,
  isCurrent,
}: CapacityAssembly) {
  if (signal.aborted) return { kind: 'cancelled' } as const
  const verified = history?.length && pressure.kind === 'evaluate' ? verifyHandoffHistory(history) : undefined
  const order = verified ? [...prices.keys()] : []
  let loaded: { nodes: readonly number[]; sources: readonly HandoffSource[] } | undefined
  const readFresh = async (cut: SafeCut) => {
    const nodes = cut.removed
    const prefix = loaded && loaded.nodes.length <= nodes.length && loaded.nodes.every((seq, index) => seq === nodes[index]) ? loaded : undefined
    if (prefix && prefix.nodes.length === nodes.length) return prefix.sources
    const suffix = prefix ? exitSuffix(cut, prefix.nodes.length, order) : cut
    if (!suffix) return undefined
    const delta = await readSources(suffix)
    if (!delta || signal.aborted || !isCurrent()) return undefined
    const sources = prefix ? [...prefix.sources, ...delta] : delta
    if (validateCut) loaded = { nodes, sources }
    return sources
  }
  const selected = await selectSafeCut<{ cut: SafeCut; handoff: CompiledHandoff }>(
    budget,
    pressure,
    cuts,
    async (cut) => {
      if (!isCurrent() || (history?.length && !verified)) return []
      const checked = new Map<SafeCut, boolean>()
      const allowed = async (actual: SafeCut): Promise<boolean> => {
        const cached = checked.get(actual)
        if (cached !== undefined) return cached
        const accepted = !signal.aborted && (!validateCut || (await validateCut(actual))) && isCurrent()
        checked.set(actual, accepted)
        return accepted
      }
      const price = (actual: SafeCut, handoff: CompiledHandoff): CompiledCut<{ cut: SafeCut; handoff: CompiledHandoff }> | undefined => {
        let removed = 0
        for (const seq of actual.removed) {
          const cost = prices.get(seq)
          if (!isTokenCount(cost)) return undefined
          removed += cost
        }
        const framed = priceHandoff(handoff.text)
        if (isTokenCount(framed) && isTokenCount(removed) && framed < removed) {
          return { inputTokens: budget.inputTokens - removed + framed, value: { cut: actual, handoff } }
        }
      }
      if (!verified) {
        if (!(await allowed(cut))) return []
        const sources = await readSources(cut)
        const handoff = sources && isCurrent() && compileCapacityHandoff(sources)
        if (handoff && sources && retainedSources?.length) {
          if (!canSeparateHandoffSources(sources, retainedSources)) return []
          const keys = new Set(sources.map(handoffSourceKey))
          const revisions = handoffRevisions([...sources, ...retainedSources]).revisions.filter(({ previous }) => keys.has(handoffSourceKey(previous)))
          if (!sameHandoffRevisions(revisions, handoff.manifest.revisions)) return []
        }
        const candidate = handoff && price(cut, handoff)
        return candidate ? [candidate] : []
      }
      const replaced = Math.min(verified.segments.length, cut.removed.length)
      if (!verified.segments.slice(0, replaced).every(({ seq }, index) => cut.removed[index] === seq)) return []
      const newCut = exitSuffix(cut, replaced, order)
      if (newCut && newCut.retained.length !== cut.retained.length + replaced) return []
      const fresh = newCut ? await readFresh(newCut) : []
      if (!fresh || (newCut && !fresh.length) || !isCurrent() || fresh.some(({ role, isError }) => role === 'tool' && isError !== false)) return []

      const candidates = []
      for (const alternative of consolidateHandoffs(verified, fresh, replaced, retainedSources)) {
        const actual = alternative.kind === 'append' ? newCut : cut
        if (!actual || !(await allowed(actual))) continue
        const candidate = price(actual, alternative.value)
        if (!candidate) continue
        candidates.push(candidate)
        // Later variants for this same cut can only improve the chosen limit.
        if (pressure.kind === 'evaluate' && candidate.inputTokens - budget.fixedTokens <= pressure.limits[0]) break
      }
      return candidates
    },
    { signal }
  )
  if (selected.kind !== 'selected') return selected
  const { inputTokens, value } = selected.candidate
  return { ...selected, cut: value.cut, candidate: { inputTokens, value: value.handoff } }
}
