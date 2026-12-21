import { compileHandoff, type CompiledHandoff, type HandoffSource } from '../compaction/handoff'
import type { PressureDecision } from '../compaction/pressure'
import { selectSafeCut, type CompiledCut, type SafeCut } from '../compaction/selection'
import { requiredToolSpans } from '../recovery/evidence'
import type { SourceSpan } from '../session/sources'
import { isTokenCount, type ContextBudget } from './budget'

/** A tool failure keeps its original role and body even when its format is unknown. */
export function compileCapacityHandoff(sources: readonly HandoffSource[], locked: readonly SourceSpan[] = []): CompiledHandoff | undefined {
  if (sources.some(({ role, isError }) => role === 'tool' && isError !== false)) return undefined
  const required = locked
  if (requiredToolSpans(sources, required).length) return undefined
  return compileHandoff({ sources, required })
}

interface CapacityAssembly {
  readonly budget: ContextBudget
  readonly pressure: PressureDecision
  readonly cuts: readonly SafeCut[]
  readonly prices: ReadonlyMap<number, number>
  readonly signal: AbortSignal
  readSources(cut: SafeCut): Promise<readonly HandoffSource[] | undefined>
  priceHandoff(text: string): number
  isCurrent(): boolean
}

/** Compare each verified handoff against the full input under one measured budget. */
export function assembleCapacityCut({ budget, pressure, cuts, prices, signal, readSources, priceHandoff, isCurrent }: CapacityAssembly) {
  return selectSafeCut<CompiledHandoff>(
    budget,
    pressure,
    cuts,
    async (cut): Promise<readonly CompiledCut<CompiledHandoff>[]> => {
      if (!isCurrent()) return []
      let removed = 0
      for (const seq of cut.removed) {
        const price = prices.get(seq)
        if (!isTokenCount(price)) return []
        removed += price
      }
      const sources = await readSources(cut)
      if (!sources || !isCurrent()) return []
      const handoff = compileCapacityHandoff(sources)
      if (!handoff) return []
      const framed = priceHandoff(handoff.text)
      if (!isTokenCount(framed) || !isTokenCount(removed) || framed >= removed) return []
      return [{ inputTokens: budget.inputTokens - removed + framed, value: handoff }]
    },
    { signal }
  )
}
