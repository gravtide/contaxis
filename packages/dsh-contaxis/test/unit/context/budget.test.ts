import { describe, expect, it } from 'vitest'
import { calculateBudget, netSavings } from '../../../src/context/budget'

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
})
