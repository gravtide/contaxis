import { sameSessionKey, type SessionKey } from './sources'

/** An explicit user confirmation for one known decision, scoped to its owning log. */
export interface DecisionConfirmation {
  readonly session: SessionKey
  readonly seq: number
  readonly supersedes?: number
}

export type DecisionRevision =
  | { readonly status: 'confirmed'; readonly currentSeq: number; readonly history: readonly number[] }
  | { readonly status: 'uncertain'; readonly history: readonly number[] }

/**
 * Resolve one decision from admitted confirmations and explicit predecessor links.
 * historyComplete means the caller has verified the history for this decision in the owning session.
 */
export function resolveDecisionRevision(session: SessionKey, confirmations: readonly DecisionConfirmation[], historyComplete: boolean): DecisionRevision {
  const bySeq = new Map<number, number | undefined>()
  let consistent = historyComplete

  for (const confirmation of confirmations) {
    if (!sameSessionKey(session, confirmation.session)) continue
    const { seq, supersedes } = confirmation
    if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0)) {
      consistent = false
      continue
    }
    if (bySeq.has(seq) && bySeq.get(seq) !== supersedes) consistent = false
    bySeq.set(seq, supersedes)
  }

  const history = [...bySeq.keys()].sort((a, b) => a - b)
  if (!consistent) return { status: 'uncertain', history }

  const superseded = new Set<number>()
  for (const [seq, prior] of bySeq) {
    if (prior === undefined) continue
    if (Object.is(prior, -0) || prior >= seq || !bySeq.has(prior)) return { status: 'uncertain', history }
    superseded.add(prior)
  }

  const active = history.filter((seq) => !superseded.has(seq))
  const [currentSeq] = active
  return active.length === 1 ? { status: 'confirmed', currentSeq, history } : { status: 'uncertain', history }
}
