import { describe, expect, it, vi } from 'vitest'
import { assessPressure } from '../../../src/compaction/pressure'
import { enumerateSafeCuts, selectSafeCut } from '../../../src/compaction/selection'
import { calculateBudget } from '../../../src/context/budget'

const budget = (U: number) =>
  calculateBudget({ window: 1100, outputTokens: 20, systemTokens: 40, toolTokens: 25, framingTokens: 5, marginTokens: 10, measuredTokens: U + 70 })!
const samples = [80, 100, 800]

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
