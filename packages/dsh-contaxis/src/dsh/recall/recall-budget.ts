import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, ToolResultMessage, ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import { isTokenCount } from '../../context/budget'
import { measureRecallSystem } from './automatic-recall-system'
import { capacityHeader, measureCapacityBudget, resolveCapacityRoute, sameRoute, type CapacityBudget, type CapacityRoute } from '../capacity/capacity-budget'

export interface RecallPrice {
  readonly before: ToolResultMessage
  readonly after: ToolResultMessage
}

type RecallBudget = CapacityRoute & { readonly limit: number }

type RecallBudgetAssessment =
  | { readonly kind: 'fits' }
  | { readonly kind: 'over-budget'; readonly reason: string; readonly recallTokens: number }
  | { readonly kind: 'unavailable'; readonly reason: string }

export const unknownRecallBudget = {
  kind: 'unavailable',
  reason: 'The model input budget could not be verified. Retry with a model that declares its context window.',
} as const

/** Resolve metadata without dispatching a model request. The step's proposal wins over the idle estimate. */
export async function resolveRecallBudget(agent: Agent, signal: AbortSignal, proposal?: LlmCallConfig): Promise<RecallBudget | undefined> {
  const route = await resolveCapacityRoute(agent, signal, proposal)
  if (route) return { ...route, limit: route.window - route.outputTokens }
}

/** Added cost of rendering the uncovered evidence at its existing tool-result positions. */
export function recallTokenDelta(agent: Agent, changes: readonly RecallPrice[]): number | undefined {
  const meter = agent.ctx.get('tokenMeter')
  if (!meter) return undefined
  let delta = 0
  for (const { before, after } of changes) {
    const oldTokens = meter.estimateMessage(before)
    const newTokens = meter.estimateMessage(after)
    if (!isTokenCount(oldTokens) || !isTokenCount(newTokens) || newTokens < oldTokens) return undefined
    delta += newTokens - oldTokens
  }
  return isTokenCount(delta) ? delta : undefined
}

/** Price the live surface and prospective messages synchronously at the write boundary. */
export function assessRecallBudget(
  agent: Agent,
  budget: RecallBudget | undefined,
  changes: readonly RecallPrice[],
  admitted: readonly UserMessage[] = [],
  tools?: readonly ToolSchema[],
  systemRebuildTokens = 0
): RecallBudgetAssessment {
  const { session } = agent
  const meter = agent.ctx.get('tokenMeter')
  if (!budget || !meter || !sameRoute(budget.config, agent.model.current())) return unknownRecallBudget
  try {
    // A recall can only target an existing result on a logged request route.
    if (!session.requestHeader()) return unknownRecallBudget
    const header = capacityHeader(agent, budget, tools)
    if (!header) return unknownRecallBudget
    let total = meter.measure(session, header).totalTokens + systemRebuildTokens
    if (!isTokenCount(total)) return unknownRecallBudget
    for (const message of admitted) {
      // The standalone estimate is verified for text that has yet to enter the surface.
      if (message.content.some(({ type }) => type !== 'text')) {
        return {
          kind: 'unavailable',
          reason: 'The admitted input includes non-text content with an unverified token cost. Retry the recall with a text-only request.',
        }
      }
      const tokens = meter.estimateMessage(message)
      if (!isTokenCount(tokens)) return unknownRecallBudget
      total += tokens
    }
    const recallTokens = recallTokenDelta(agent, changes)
    if (recallTokens === undefined) return unknownRecallBudget
    total += recallTokens
    if (!isTokenCount(total)) return unknownRecallBudget
    if (total > budget.limit) {
      return {
        kind: 'over-budget',
        recallTokens,
        reason:
          'Recall would exceed the model input budget by ' +
          (total - budget.limit) +
          ' estimated tokens (' +
          total +
          ' needed; ' +
          Math.max(0, budget.limit) +
          ' available after reserving output). Retry with a smaller range or a model with a larger context window. Run /probe to see recallable ranges.',
      }
    }
    return { kind: 'fits' }
  } catch {
    return unknownRecallBudget
  }
}

/** Share M3's committed surface, prospective input, declarations and output reserve at the request boundary. */
export async function measureAutomaticRecallBudget(
  agent: Agent,
  signal: AbortSignal,
  route: RecallBudget,
  admitted: readonly UserMessage[],
  tools?: readonly ToolSchema[]
) {
  const systemRebuildTokens = measureRecallSystem(agent, signal)
  if (systemRebuildTokens === undefined) return undefined
  return measureCapacityBudget({ agent, signal, admitted, tools, systemRebuildTokens, target: route.config }, route)
}

export function assessAutomaticRecallBudget(budget: CapacityBudget | undefined, recallTokens: number | undefined): RecallBudgetAssessment {
  if (!budget || !isTokenCount(recallTokens)) return unknownRecallBudget
  const deficit = budget.U + recallTokens - budget.B
  return deficit <= 0
    ? { kind: 'fits' }
    : { kind: 'over-budget', recallTokens, reason: 'Automatic recall needs ' + deficit + ' more estimated tokens in this request.' }
}
