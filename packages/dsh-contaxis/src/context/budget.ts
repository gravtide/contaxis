/** Full estimate of the committed surface, including its fixed prompt and tools. */
export interface BudgetInput {
  readonly window: number
  readonly outputTokens: number
  readonly systemTokens: number
  readonly toolTokens: number
  readonly framingTokens?: number
  readonly marginTokens?: number
  readonly measuredTokens: number
  readonly admittedTokens?: number
  readonly recallTokens?: number
  readonly rebuildTokens?: number
}

export interface ContextBudget {
  /** Net capacity available for the conversation. A negative budget is a fixed-cost conflict. */
  readonly B: number
  /** Occupancy on the same basis as B. Rebuild is a prospective addition to the baseline. */
  readonly U: number
  readonly fixedTokens: number
  /** Complete prospective input cost, without the output reservation or margin. */
  readonly inputTokens: number
}

export function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function calculateBudget({
  window,
  outputTokens,
  systemTokens,
  toolTokens,
  framingTokens = 0,
  marginTokens = 0,
  measuredTokens,
  admittedTokens = 0,
  recallTokens = 0,
  rebuildTokens = 0,
}: BudgetInput): ContextBudget | undefined {
  const fixedTokens = systemTokens + toolTokens + framingTokens
  const inputTokens = measuredTokens + admittedTokens + recallTokens + rebuildTokens
  const reserved = fixedTokens + outputTokens + marginTokens
  if (
    window <= 0 ||
    ![
      window,
      outputTokens,
      systemTokens,
      toolTokens,
      framingTokens,
      marginTokens,
      measuredTokens,
      admittedTokens,
      recallTokens,
      rebuildTokens,
      fixedTokens,
      inputTokens,
      reserved,
    ].every(isTokenCount) ||
    measuredTokens < fixedTokens
  )
    return undefined

  return { B: window - reserved, U: inputTokens - fixedTokens, fixedTokens, inputTokens }
}

/** Candidate is a complete estimated input under the same route and obligations. */
export function netSavings(before: ContextBudget, candidateInputTokens: number): number | undefined {
  if (!isTokenCount(candidateInputTokens) || candidateInputTokens < before.fixedTokens) return undefined
  return before.inputTokens - candidateInputTokens
}
