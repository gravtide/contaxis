import { describe, expect, it, vi } from 'vitest'
import { calculateBudget, netSavings } from '../../src/context/budget'
import { assessPressure, growthAllowance, recordGrowth, type GrowthSample } from '../../src/compaction/pressure'
import { enumerateSafeCuts, selectSafeCut } from '../../src/compaction/selection'
import type { SessionKey } from '../../src/session/sources'

const session: SessionKey = { id: 's', version: 4, createdAt: 1, inheritedEventCount: 0, isSeeded: false }
const budget = (U: number) =>
  calculateBudget({ window: 1100, outputTokens: 20, systemTokens: 40, toolTokens: 25, framingTokens: 5, marginTokens: 10, measuredTokens: U + 70 })!
const samples = [80, 100, 800]

describe('request budget', () => {
  it('accounts for fixed costs once and compares complete prospective inputs', () => {
    const value = calculateBudget({
      window: 4000,
      outputTokens: 500,
      systemTokens: 250,
      toolTokens: 200,
      framingTokens: 50,
      marginTokens: 100,
      measuredTokens: 2800,
      admittedTokens: 300,
      recallTokens: 400,
      rebuildTokens: 150,
    })!
    expect(value).toEqual({ B: 2900, U: 3150, fixedTokens: 500, inputTokens: 3650 })
    expect(netSavings(value, 3390)).toBe(260)
    expect(netSavings(value, 3660)).toBe(-10)
    expect(netSavings(value, 0)).toBeUndefined()
    expect(calculateBudget({ window: 1000, outputTokens: 0, systemTokens: 201, toolTokens: 0, measuredTokens: 200 })).toBeUndefined()
  })

  it('reports unknown and unavailable fixed budget separately', () => {
    expect(assessPressure(undefined, samples)).toEqual({ kind: 'unknown' })
    const exhausted = calculateBudget({ window: 100, outputTokens: 80, systemTokens: 20, toolTokens: 1, measuredTokens: 21 })
    expect(assessPressure(exhausted, samples)).toEqual({ kind: 'fixed-cost-conflict' })
  })
})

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
})

describe('safe cuts', () => {
  const nodes = [
    { seq: 0, protected: true },
    { seq: 23 },
    { seq: 12, boundary: 'tool-group', unsafeBefore: true },
    { seq: 13 },
    { seq: 14, boundary: 'tool-group' },
    { seq: 15, boundary: 'user-turn' },
    { seq: 16, boundary: 'user-turn', protected: true },
    { seq: 17, boundary: 'user-turn' },
  ] as const
  const cuts = enumerateSafeCuts(nodes, 1, true)

  it('uses visible order, stops at protection and skips boundaries with unclosed tools', () => {
    expect(cuts.map(({ kind, startSeq, endSeq }) => [kind, startSeq, endSeq])).toEqual([
      ['user-turn', 23, 14],
      ['user-turn', 23, 15],
      ['tool-group', 23, 13],
    ])
    expect(cuts[0].removed).toEqual([23, 12, 13, 14])
    expect(cuts[0].retained).toEqual([0, 15, 16, 17])
    expect(enumerateSafeCuts(nodes, 1, false)).toEqual(cuts.slice(0, 2))
    expect(enumerateSafeCuts(nodes, 2, true)).toEqual([])
    expect(enumerateSafeCuts([...nodes, nodes[0]], 1, true)).toEqual([])
  })

  it('chooses the strictest fitting target before size, only scanning until the first strict fit', async () => {
    const before = budget(1040)
    const compile = vi.fn((cut: (typeof cuts)[number]) => {
      const occupancy = cut.endSeq === 14 ? 920 : 780
      return [{ inputTokens: before.fixedTokens + occupancy, value: String(cut.endSeq) }]
    })
    const selected = await selectSafeCut(before, assessPressure(before, samples), cuts, compile)
    expect(selected).toMatchObject({ kind: 'selected', limit: 800, savedTokens: 260, candidate: { value: '15' } })
    expect(compile.mock.calls.map(([cut]) => cut.endSeq)).toEqual([14, 15])
  })

  it('falls through to closed tool groups only on hard overflow without a whole-turn fit', async () => {
    const compile = vi.fn((cut: (typeof cuts)[number]) => [{ inputTokens: cut.kind === 'tool-group' ? 980 : 1130, value: cut.endSeq }])
    const hard = budget(1040)
    expect(await selectSafeCut(hard, assessPressure(hard, samples), cuts, compile)).toMatchObject({
      kind: 'selected',
      limit: 1000,
      candidate: { value: 13 },
    })
    expect(compile.mock.calls.map(([cut]) => cut.endSeq)).toEqual([14, 15, 13])
    const soft = budget(940)
    expect(await selectSafeCut(soft, assessPressure(soft, samples), cuts, compile)).toEqual({ kind: 'keep' })
  })

  it('allows ordered render alternatives and skips repeated no-progress plans or cancelled trial work', async () => {
    const before = budget(1040)
    const pressure = assessPressure(before, samples)
    const compile = vi.fn(async () => [
      { inputTokens: 1100, value: 'append' },
      { inputTokens: 850, value: 'consolidate' },
    ])
    expect(await selectSafeCut(before, pressure, cuts, compile, { planKey: 'same', noProgressKey: 'same' })).toEqual({ kind: 'fallback' })
    expect(compile).not.toHaveBeenCalled()
    const abort = new AbortController()
    expect(
      await selectSafeCut(
        before,
        pressure,
        cuts,
        async () => {
          abort.abort()
          return []
        },
        { signal: abort.signal }
      )
    ).toEqual({ kind: 'cancelled' })
    expect(await selectSafeCut(before, pressure, cuts, compile)).toMatchObject({ kind: 'selected', candidate: { value: 'consolidate' } })
  })
})
