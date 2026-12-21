import { isTokenCount, type ContextBudget } from '../context/budget'
import type { RequestKey } from '../session/requests'
import { sameSessionKey, type SessionKey } from '../session/sources'

export interface GrowthSample {
  readonly session: SessionKey
  readonly pricingKey: string
  readonly request: RequestKey
  /** Committed original input event seqs in this request. Use an empty list for confirmed requests without natural input. */
  readonly inputSeqs: readonly number[]
  readonly tokens: number
  readonly outcome: 'returned' | 'unconfirmed' | 'replayed'
}

/** Serializable confirmed cursor and the last three samples for the current pricing basis. */
export interface GrowthState {
  readonly session: SessionKey
  readonly pricingKey: string
  readonly request: RequestKey
  readonly latestInputSeq: number
  readonly samples: readonly number[]
  readonly sampleTurns?: readonly number[]
}

/** Fold confirmed observations in committed request order, including during log rehydration. */
export function recordGrowth(state: GrowthState | undefined, sample: GrowthSample): GrowthState | undefined {
  const { session, pricingKey, request, inputSeqs, tokens, outcome } = sample
  if (
    outcome !== 'returned' ||
    !pricingKey.trim() ||
    !isTokenCount(request.turn) ||
    !isTokenCount(request.step) ||
    !isTokenCount(tokens) ||
    (inputSeqs.length === 0 && tokens !== 0) ||
    !inputSeqs.every(isTokenCount) ||
    new Set(inputSeqs).size !== inputSeqs.length
  )
    return state

  const prior = state && sameSessionKey(state.session, session) ? state : undefined
  if (prior && (request.turn < prior.request.turn || (request.turn === prior.request.turn && request.step <= prior.request.step))) return state
  if (inputSeqs.some((seq) => seq <= (prior?.latestInputSeq ?? -1))) return state

  const latestInputSeq = inputSeqs.reduce((max, seq) => Math.max(max, seq), prior?.latestInputSeq ?? -1)
  const samples = prior?.pricingKey === pricingKey ? prior.samples.slice(-2) : []
  const sampleTurns = prior?.pricingKey === pricingKey ? (prior.sampleTurns ?? prior.samples.map(() => prior.request.turn)).slice(-2) : []
  return { session, pricingKey, request, latestInputSeq, samples: [...samples, tokens], sampleTurns: [...sampleTurns, request.turn] }
}

export function growthAllowance(B: number, samples: readonly number[]): number {
  if (!isTokenCount(B) || samples.length < 3) return 0
  const recent = samples.slice(-3)
  if (!recent.every(isTokenCount)) return 0
  return Math.min(Math.floor(B / 4), recent.sort((a, b) => a - b)[1])
}

export type PressureTrigger = 'automatic' | 'manual' | 'host-pressure' | 'overflow'
export type PressureDecision =
  | { readonly kind: 'keep' | 'unknown' | 'fixed-cost-conflict' }
  | { readonly kind: 'evaluate'; readonly hard: boolean; readonly growth: number; readonly limits: readonly number[] }

export function assessPressure(budget: ContextBudget | undefined, samples: readonly number[], trigger: PressureTrigger = 'automatic'): PressureDecision {
  if (!budget) return { kind: 'unknown' }
  const { B, U } = budget
  if (B <= 0) return { kind: 'fixed-cost-conflict' }
  const growth = growthAllowance(B, samples)
  const hard = U > B || trigger === 'overflow'
  if (trigger === 'automatic' && U <= B - growth) return { kind: 'keep' }

  const target = B - 2 * growth
  const limits = hard || trigger !== 'automatic' ? [...new Set([target, B - growth, B])] : [target]
  return { kind: 'evaluate', hard, growth, limits }
}
