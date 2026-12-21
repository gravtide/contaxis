import { isTokenCount, netSavings, type ContextBudget } from '../context/budget'
import type { PressureDecision } from './pressure'

export interface CutNode {
  readonly seq: number
  /** A verified boundary immediately before this node. */
  readonly boundary?: 'user-turn' | 'tool-group'
  /** This node may not exit the current view. Includes system head, current input and locked evidence. */
  readonly protected?: boolean
  /** Boundary splits an open, ambiguous, or otherwise unsafe tool group. */
  readonly unsafeBefore?: boolean
}

export interface SafeCut {
  /** Optional for caller-constructed ranges; enumerated ranges expose a constant-time count. */
  readonly removedCount?: number
  readonly kind: 'user-turn' | 'tool-group'
  readonly startSeq: number
  readonly endSeq: number
  readonly removed: readonly number[]
  readonly retained: readonly number[]
}

/** Build a range once its positional boundaries and protection have been verified. */
export function surfaceCut(order: readonly number[], start: number, end: number, kind: SafeCut['kind']): SafeCut {
  return {
    kind,
    startSeq: order[start],
    endSeq: order[end - 1],
    removedCount: end - start,
    get removed() {
      return order.slice(start, end)
    },
    get retained() {
      return [...order.slice(0, start), ...order.slice(end)]
    },
  }
}

/** Group boundaries and protection are supplied from the verified current surface. */
export function enumerateSafeCuts(nodes: readonly CutNode[], startIndex: number, hard: boolean): SafeCut[] {
  if (
    !isTokenCount(startIndex) ||
    startIndex >= nodes.length ||
    nodes.some(({ seq }) => !isTokenCount(seq)) ||
    new Set(nodes.map(({ seq }) => seq)).size !== nodes.length ||
    nodes[startIndex].unsafeBefore
  )
    return []

  const turns: SafeCut[] = []
  const tools: SafeCut[] = []
  const order = nodes.map(({ seq }) => seq)
  for (let index = startIndex + 1; index < nodes.length; index += 1) {
    if (nodes[index - 1].protected) break
    const { boundary, unsafeBefore } = nodes[index]
    if (!boundary || unsafeBefore || (boundary === 'tool-group' && !hard)) continue
    const cut = surfaceCut(order, startIndex, index, boundary)
    if (boundary === 'user-turn') turns.push(cut)
    else tools.push(cut)
  }
  return [...turns, ...tools]
}

function prefixSize(cut: SafeCut): number {
  return cut.removedCount ?? cut.removed.length
}

export interface CompiledCut<T> {
  /** Complete prospective input, including rendered handoff, packaging and any rebuilt tail. */
  readonly inputTokens: number
  readonly value: T
}

export type CutSelection<T> =
  | { readonly kind: 'selected'; readonly cut: SafeCut; readonly candidate: CompiledCut<T>; readonly limit: number; readonly savedTokens: number }
  | { readonly kind: 'keep' | 'fallback' | 'cancelled' }

/**
 * Compile each safe position at most once, shortest first within its boundary type.
 * A compiler returns only verified alternatives, in preference order, or an empty list.
 * The caller can skip a previously tested cut by passing its last no-progress plan key unchanged.
 */
export async function selectSafeCut<T>(
  budget: ContextBudget,
  pressure: PressureDecision,
  cuts: readonly SafeCut[],
  compile: (cut: SafeCut) => readonly CompiledCut<T>[] | Promise<readonly CompiledCut<T>[]>,
  options: { readonly signal?: AbortSignal; readonly planKey?: string; readonly noProgressKey?: string } = {}
): Promise<CutSelection<T>> {
  if (options.signal?.aborted) return { kind: 'cancelled' }
  if (pressure.kind !== 'evaluate') return { kind: pressure.kind === 'keep' ? 'keep' : 'fallback' }
  const noFit = { kind: pressure.hard ? 'fallback' : 'keep' } as const
  if (options.planKey !== undefined && options.planKey === options.noProgressKey) return noFit

  type Selected = Extract<CutSelection<T>, { kind: 'selected' }>
  const seen = new Set<string>()
  for (const kind of ['user-turn', 'tool-group'] as const) {
    if (kind === 'tool-group' && !pressure.hard) break
    const group = cuts.filter((cut) => cut.kind === kind).sort((a, b) => prefixSize(a) - prefixSize(b))
    const fits = new Map<number, Selected>()
    for (const cut of group) {
      const identity = `${cut.startSeq}/${cut.endSeq}`
      if (seen.has(identity)) continue
      seen.add(identity)
      const candidates = await compile(cut)
      if (options.signal?.aborted) return { kind: 'cancelled' }
      for (const candidate of candidates) {
        const savedTokens = netSavings(budget, candidate.inputTokens)
        if (savedTokens === undefined || savedTokens <= 0) continue
        const occupancy = candidate.inputTokens - budget.fixedTokens
        for (const limit of pressure.limits) {
          if (!fits.has(limit) && occupancy <= limit) fits.set(limit, { kind: 'selected', cut, candidate, limit, savedTokens })
        }
      }
      const strict = fits.get(pressure.limits[0])
      if (strict) return strict
    }
    for (const limit of pressure.limits) {
      const selected = fits.get(limit)
      if (selected) return selected
    }
  }
  return noFit
}
