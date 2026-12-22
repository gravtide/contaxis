import { describe, expect, it } from 'vitest'
import { assessPressure, growthAllowance, recordGrowth, type GrowthSample } from '../../../src/compaction/pressure'
import { calculateBudget } from '../../../src/context/budget'
import type { SessionKey } from '../../../src/session/sources'

const session: SessionKey = { id: 's', version: 4, createdAt: 1, inheritedEventCount: 0, isSeeded: false }
const budget = (U: number) =>
  calculateBudget({ window: 1100, outputTokens: 20, systemTokens: 40, toolTokens: 25, framingTokens: 5, marginTokens: 10, measuredTokens: U + 70 })!
const samples = [80, 100, 800]

describe('growth and pressure', () => {
  function sample(turn: number, tokens: number, changes: Partial<GrowthSample> = {}): GrowthSample {
    return { session, pricingKey: 'target-a', request: { turn, step: 1 }, inputSeqs: [turn * 2], tokens, outcome: 'returned', ...changes }
  }

  it('records settled logical inputs once across retry, explicit replay and checkpoint restore', () => {
    const first = recordGrowth(undefined, sample(1, 80))!
    expect(recordGrowth(first, sample(2, 400, { outcome: 'unconfirmed' }))).toBe(first)
    const second = recordGrowth(first, sample(2, 100))!
    expect(recordGrowth(second, sample(2, 900))).toBe(second)
    expect(recordGrowth(second, sample(3, 600, { outcome: 'replayed' }))).toBe(second)
    expect(recordGrowth(second, sample(3, 600, { inputSeqs: [2, 4] }))).toBe(second)
    const reopened = JSON.parse(JSON.stringify(second))
    expect(recordGrowth(reopened, sample(2, 100))).toBe(reopened)
    const third = recordGrowth(reopened, sample(3, 800))!
    expect(third.samples).toEqual(samples)
    expect(growthAllowance(1000, third.samples)).toBe(100)
    expect(growthAllowance(40, third.samples)).toBe(10)
    expect(growthAllowance(1000, second.samples)).toBe(0)
    expect(recordGrowth(third, sample(4, 500, { pricingKey: 'target-b' }))?.samples).toEqual([500])
    expect(recordGrowth(third, sample(1, 200, { session: { ...session, createdAt: 2 } }))?.samples).toEqual([200])
  })

  it('triggers at the correct boundary and preserves stricter targets under hard pressure', () => {
    expect(assessPressure(budget(900), samples)).toEqual({ kind: 'keep' })
    expect(assessPressure(budget(940), samples)).toMatchObject({ kind: 'evaluate', hard: false, limits: [800] })
    expect(assessPressure(budget(1040), samples)).toMatchObject({ kind: 'evaluate', hard: true, limits: [800, 900, 1000] })
    expect(assessPressure(budget(700), [], 'host-pressure')).toMatchObject({ kind: 'evaluate', hard: false, limits: [1000] })
    expect(assessPressure(budget(700), [], 'overflow')).toMatchObject({ kind: 'evaluate', hard: true, limits: [1000] })
  })

  it('reports unknown and unavailable fixed budget separately', () => {
    expect(assessPressure(undefined, samples)).toEqual({ kind: 'unknown' })
    const exhausted = calculateBudget({ window: 100, outputTokens: 80, systemTokens: 20, toolTokens: 1, measuredTokens: 21 })
    expect(assessPressure(exhausted, samples)).toEqual({ kind: 'fixed-cost-conflict' })
  })
})
