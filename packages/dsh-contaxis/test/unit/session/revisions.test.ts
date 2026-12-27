import { describe, expect, it } from 'vitest'
import { resolveDecisionRevision, type DecisionConfirmation } from '../../../src/session/revisions'
import type { SessionKey } from '../../../src/session/sources'

const session: SessionKey = { id: 'session', createdAt: 10, version: 4, isSeeded: false, inheritedEventCount: 0 }

describe('explicit decision revisions', () => {
  const firstA: DecisionConfirmation = { session, seq: 1 }
  const nextB: DecisionConfirmation = { session, seq: 4, supersedes: 1 }
  const reaffirmedA: DecisionConfirmation = { session, seq: 7, supersedes: 4 }

  it('retains every confirmation in A → B → A while replay and delivery order have no effect', () => {
    expect(resolveDecisionRevision(session, [firstA, nextB], true)).toEqual({ status: 'confirmed', currentSeq: 4, history: [1, 4] })
    expect(resolveDecisionRevision(session, [firstA, nextB, reaffirmedA], true)).toEqual({ status: 'confirmed', currentSeq: 7, history: [1, 4, 7] })
    expect(resolveDecisionRevision(session, [reaffirmedA, { ...firstA }, nextB, firstA, reaffirmedA], true)).toEqual({
      status: 'confirmed',
      currentSeq: 7,
      history: [1, 4, 7],
    })
  })

  it('keeps the outcome uncertain with incomplete history or no explicit link between confirmations', () => {
    expect(resolveDecisionRevision(session, [firstA], false)).toEqual({ status: 'uncertain', history: [1] })
    expect(resolveDecisionRevision(session, [firstA, { session, seq: 7 }], true)).toEqual({ status: 'uncertain', history: [1, 7] })
    expect(resolveDecisionRevision(session, [], true)).toEqual({ status: 'uncertain', history: [] })
  })

  it('keeps forks and conflicting deliveries uncertain', () => {
    expect(resolveDecisionRevision(session, [firstA, nextB, { ...reaffirmedA, supersedes: 1 }], true)).toEqual({
      status: 'uncertain',
      history: [1, 4, 7],
    })
    expect(resolveDecisionRevision(session, [firstA, nextB, { session, seq: nextB.seq }], true)).toEqual({ status: 'uncertain', history: [1, 4] })
    expect(resolveDecisionRevision(session, [nextB, { ...firstA, supersedes: 4 }], true)).toEqual({ status: 'uncertain', history: [1, 4] })
  })

  it('does not resolve a predecessor from a different session or lifecycle', () => {
    const priorFromOtherSession = { ...firstA, session: { ...session, createdAt: 20 } }
    expect(resolveDecisionRevision(session, [priorFromOtherSession, nextB], true)).toEqual({ status: 'uncertain', history: [4] })
  })
})
