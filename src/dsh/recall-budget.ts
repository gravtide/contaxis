import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, ToolResultMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import { isTokenCount } from '../context/budget'
import { capacityHeader, resolveCapacityRoute, sameRoute, type CapacityRoute } from './capacity-budget'

interface RecallPrice {
  readonly before: ToolResultMessage
  readonly after: ToolResultMessage
}

type RecallBudget = CapacityRoute & { readonly limit: number }

const unknownBudget = 'The model input budget could not be verified. Retry with a model that declares its context window.'

/** Resolve metadata without dispatching a model request. The step's proposal wins over the idle estimate. */
export async function resolveRecallBudget(agent: Agent, signal: AbortSignal, proposal?: LlmCallConfig): Promise<RecallBudget | undefined> {
  const route = await resolveCapacityRoute(agent, signal, proposal)
  if (route) return { ...route, limit: route.window - route.outputTokens }
}

/** Price the live surface and prospective messages synchronously at the write boundary. */
export function recallBudgetRejection(
  agent: Agent,
  budget: RecallBudget | undefined,
  changes: readonly RecallPrice[],
  admitted: readonly UserMessage[] = []
): string | undefined {
  const { session } = agent
  const meter = agent.ctx.get('tokenMeter')
  if (!budget || !meter || !sameRoute(budget.config, agent.model.current())) return unknownBudget
  try {
    // A recall can only target an existing result on a logged request route.
    if (!session.requestHeader()) return unknownBudget
    const header = capacityHeader(agent, budget)
    if (!header) return unknownBudget
    let total = meter.measure(session, header).totalTokens
    if (!isTokenCount(total)) return unknownBudget
    for (const message of admitted) {
      // The surface meter knows how to project attachments already in the log.
      // For input still in admission, the standalone estimate is verified for text.
      if (message.content.some(({ type }) => type !== 'text')) {
        return 'The admitted input includes non-text content with an unverified token cost. Retry the recall with a text-only request.'
      }
      const tokens = meter.estimateMessage(message)
      if (!isTokenCount(tokens)) return unknownBudget
      total += tokens
    }
    for (const { before, after } of changes) {
      const oldTokens = meter.estimateMessage(before)
      const newTokens = meter.estimateMessage(after)
      if (!isTokenCount(oldTokens) || !isTokenCount(newTokens) || newTokens < oldTokens) return unknownBudget
      total += newTokens - oldTokens
    }
    if (!isTokenCount(total)) return unknownBudget
    if (total > budget.limit) {
      return `Recall would exceed the model input budget by ${total - budget.limit} estimated tokens (${total} needed; ${Math.max(0, budget.limit)} available after reserving output). Retry with a smaller range or a model with a larger context window.`
    }
  } catch {
    return unknownBudget
  }
}
