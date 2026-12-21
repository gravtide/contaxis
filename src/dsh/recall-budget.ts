import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, ToolResultMessage, ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import type { EpochHeader } from '@deepseek-ai/dsh-session'

interface RecallPrice {
  readonly before: ToolResultMessage
  readonly after: ToolResultMessage
}

interface RecallBudget {
  readonly limit: number
  readonly config: LlmCallConfig
  readonly adapterDefaults: EpochHeader['adapterDefaults']
}

const unknownBudget = 'The model input budget could not be verified. Retry with a model that declares its context window.'

/** Resolve metadata without dispatching a model request. The step's proposal wins over the idle estimate. */
export async function resolveRecallBudget(agent: Agent, signal: AbortSignal, proposal?: LlmCallConfig): Promise<RecallBudget | undefined> {
  const selection = agent.model.current()
  const llm = agent.ctx.get('llm')
  if (!llm || !selection || (proposal && !sameRoute(proposal, selection))) return undefined
  const previous = agent.session.requestHeader()
  const previousCap = previous?.adapterDefaults?.maxTokens ? undefined : previous?.config.maxTokens
  const configured = Math.max(previousCap ?? 0, agent.options.maxTokens ?? 0)
  const request = proposal ?? { ...selection, ...(configured > 0 ? { maxTokens: configured } : {}) }
  try {
    const info = await llm.resolveModelInfo(request.provider, request.model, signal)
    const window = info.context?.contextWindow
    const reserved = request.maxTokens ?? info.defaultMaxTokens ?? 0
    if (signal.aborted || !validCount(window) || window === 0 || !validCount(reserved) || !sameRoute(request, agent.model.current())) return undefined
    const effort = request.reasoningEffort ?? info.reasoning?.defaultEffort
    const maxTokens = request.maxTokens ?? info.defaultMaxTokens
    return {
      limit: window - reserved,
      config: { ...request, ...(effort === undefined ? {} : { reasoningEffort: effort }), ...(maxTokens === undefined ? {} : { maxTokens }) },
      adapterDefaults: {
        ...(request.reasoningEffort === undefined && effort !== undefined ? { reasoningEffort: true } : {}),
        ...(request.maxTokens === undefined && maxTokens !== undefined ? { maxTokens: true } : {}),
      },
    }
  } catch {
    return undefined
  }
}

function sameRoute(config: LlmCallConfig, selection: ReturnType<Agent['model']['current']>): boolean {
  return config.provider === selection?.provider && config.model === selection.model
}

function validCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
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
  const tools = agent.ctx.get('tools')
  if (!budget || !meter || !tools || !sameRoute(budget.config, agent.model.current())) return unknownBudget
  try {
    const current = session.requestHeader()
    if (!current) return unknownBudget
    const header: EpochHeader = { ...current, config: budget.config, adapterDefaults: budget.adapterDefaults }
    const scopedTools: ToolSchema[] = tools.getAll(agent).map(({ name, description, parameters, deferLoading }) => ({
      name,
      description,
      parameters,
      ...(deferLoading === true ? { deferLoading } : {}),
    }))
    let total = meter.measure(session, header).totalTokens
    // Keep the previous header price for any extra prompt-provided tools and
    // account for new registry declarations without assuming a removal saves space.
    const currentToolSet = new Set((current.tools ?? []).map((tool) => JSON.stringify(tool)))
    const additionalTools = scopedTools.filter((tool) => !currentToolSet.has(JSON.stringify(tool)))
    if (additionalTools.length) {
      total = Math.max(total, meter.measure(session, { ...header, tools: [...(current.tools ?? []), ...additionalTools] }).totalTokens)
    }
    if (!validCount(total)) return unknownBudget
    for (const message of admitted) {
      // The surface meter knows how to project attachments already in the log.
      // For input still in admission, the standalone estimate is verified for text.
      if (message.content.some(({ type }) => type !== 'text')) {
        return 'The admitted input includes non-text content with an unverified token cost. Retry the recall with a text-only request.'
      }
      const tokens = meter.estimateMessage(message)
      if (!validCount(tokens)) return unknownBudget
      total += tokens
    }
    for (const { before, after } of changes) {
      const oldTokens = meter.estimateMessage(before)
      const newTokens = meter.estimateMessage(after)
      if (!validCount(oldTokens) || !validCount(newTokens) || newTokens < oldTokens) return unknownBudget
      total += newTokens - oldTokens
    }
    if (!validCount(total)) return unknownBudget
    if (total > budget.limit) {
      return `Recall would exceed the model input budget by ${total - budget.limit} estimated tokens (${total} needed; ${Math.max(0, budget.limit)} available after reserving output). Retry with a smaller range or a model with a larger context window.`
    }
  } catch {
    return unknownBudget
  }
}
