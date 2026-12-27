import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import {
  createSystemMessage,
  type ContentBlock,
  type LlmCallConfig,
  type Message,
  type ToolSchema,
  type ToolUpdate,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { isDeepStrictEqual } from 'node:util'
import { calculateBudget, isTokenCount, type ContextBudget } from '../../context/budget'

export interface CapacityRoute {
  readonly window: number
  readonly outputTokens: number
  readonly config: LlmCallConfig
  readonly adapterDefaults: EpochHeader['adapterDefaults']
  readonly toolUpdate?: ToolUpdate
}

export interface CapacityBudgetRequest {
  readonly agent: Agent
  readonly signal: AbortSignal
  /** Newly admitted messages still absent from the committed surface. Retry normally passes []. */
  readonly admitted: readonly UserMessage[]
  /** The pre-step selection or effective config captured for the attempted request. */
  readonly target?: LlmCallConfig
  /** The retry already has a resolved request envelope. Omitted uses pre-step control inference. */
  readonly phase?: 'pre-step' | 'request-error'
  /** Verified, still-unwritten increase in request tokens, including any recall framing. */
  readonly recallTokens?: number
  /** Prospective system/runtime rebuild and tool-change notice cost not represented by the surface or admitted messages. */
  readonly systemRebuildTokens?: number
  readonly marginTokens?: number
  /** Exact tool envelope when supplied by the host. Otherwise use a conservative registry/header union. */
  readonly tools?: readonly ToolSchema[]
}

export interface CapacityBudget extends ContextBudget {
  readonly route: CapacityRoute
  readonly measurement: ReturnType<TokenMeter['measure']>
  readonly pricingKey: string
  readonly committedTokens: number
  readonly admittedTokens: number
  readonly recallTokens: number
  readonly systemRebuildTokens: number
  /** Whether the caller supplied a verified incremental rebuild estimate. */
  readonly rebuildKnown: boolean
  readonly systemTokens: number
  readonly toolTokens: number
}

/** Resolve the adapter's configuration without dispatching its stream. */
export async function resolveCapacityRoute(agent: Agent, signal: AbortSignal, proposal?: LlmCallConfig, inferCap = false): Promise<CapacityRoute | undefined> {
  const llm = agent.ctx.get('llm')
  const selection = agent.model.current()
  if (!llm || !selection || (proposal && !sameRoute(proposal, selection))) return undefined
  const previous = agent.session.requestHeader()
  const previousCap = previous?.adapterDefaults?.maxTokens ? undefined : previous?.config.maxTokens
  const configured = Math.max(previousCap ?? 0, agent.options.maxTokens ?? 0)
  const request: LlmCallConfig = proposal ?? selection
  const config = (proposal === undefined || inferCap) && request.maxTokens === undefined && configured > 0 ? { ...request, maxTokens: configured } : request
  try {
    const prepared = await llm.prepareCall(config, signal)
    const window = prepared.context?.contextWindow
    const outputTokens = prepared.config.maxTokens ?? 0
    const current = agent.model.current()
    if (
      signal.aborted ||
      !isTokenCount(window) ||
      window === 0 ||
      !isTokenCount(outputTokens) ||
      !sameRoute(selection, current) ||
      selection.reasoningEffort !== current?.reasoningEffort
    )
      return undefined
    return { window, outputTokens, config: prepared.config, adapterDefaults: prepared.adapterDefaults, toolUpdate: prepared.toolUpdate }
  } catch {
    return undefined
  }
}

export function sameRoute(config: ModelSelection, selection: Readonly<ModelSelection> | undefined): boolean {
  return config.provider === selection?.provider && config.model === selection.model
}

export interface AdmissionPrompt {
  readonly systemText?: string
  readonly tools: readonly ToolSchema[]
}

/** A lower bound in DSH's pricing model, independent of removable history and request-usage anchors. */
export async function measureAdmissionFloor(agent: Agent, route: CapacityRoute, admitted: readonly UserMessage[], prompt?: AdmissionPrompt) {
  const { estimateContent, estimateSystemMessage, estimateToolsTokens, ROLE_OVERHEAD } = await import('@deepseek-ai/dsh-token-meter/estimate')
  const previous = agent.session.requestHeader()
  const priorCap = previous?.adapterDefaults?.maxTokens ? undefined : previous?.config.maxTokens
  // A fresh loop can seed a cap different from the one logged by the prior loop.
  const output = previous && priorCap !== agent.options.maxTokens ? Math.min(priorCap ?? 0, agent.options.maxTokens ?? 0) : route.outputTokens
  const system = prompt?.systemText ? estimateSystemMessage(createSystemMessage(prompt.systemText)) : 0
  // For routes using tool updates the adapter may send only a subset of declarations.
  const tools =
    route.toolUpdate === undefined && prompt
      ? estimateToolsTokens({ config: route.config, tools: prompt.tools.map(({ name, description, parameters }) => ({ name, description, parameters })) })
      : 0
  const fixed = output + system + tools
  const ordinary = admitted.filter(({ source }) => source.kind === 'user')
  const textTokens = ({ content }: Message) => {
    const blocks = content.filter(({ type }) => type === 'text')
    return blocks.length ? estimateContent(blocks) + ROLE_OVERHEAD : 0
  }
  const largest = ordinary.reduce((max, message) => Math.max(max, textTokens(message)), 0)
  return {
    fixed,
    largest,
    /** Prove the retained request is still too large after cuts and paging have been tried. */
    retained(): number {
      const seen = new Set(ordinary.map(({ id }) => id))
      let tokens = 0
      for (const message of agent.session.deriveMessages()) {
        if (message.role === 'system' || message.role === 'developer' || seen.has(message.id)) continue
        seen.add(message.id)
        tokens += textTokens(message)
      }
      // All pending ordinary inputs are still mandatory. Their IDs are separate from the retained messages.
      for (const message of new Map(ordinary.map((message) => [message.id, message])).values()) tokens += textTokens(message)
      return fixed + tokens
    },
  }
}

export function capacityHeader(agent: Agent, route: CapacityRoute, tools?: readonly ToolSchema[]): EpochHeader | undefined {
  const current = agent.session.requestHeader()
  const header: EpochHeader = { config: route.config, adapterDefaults: route.adapterDefaults }
  if (tools !== undefined) return { ...header, tools: [...tools] }

  const registry = agent.ctx.get('tools')
  if (!registry) return undefined
  const declared: ToolSchema[] = registry.getAll(agent).map(({ name, description, parameters, deferLoading }) => ({
    name,
    description,
    parameters,
    ...(deferLoading === true ? { deferLoading } : {}),
  }))
  const combined = new Map((current?.tools ?? []).map((tool) => [tool.name, tool]))
  for (const tool of declared) combined.set(tool.name, tool)
  return combined.size ? { ...header, tools: [...combined.values()] } : header
}

type Image = Extract<ContentBlock, { type: 'image' }>
function messageImages(messages: readonly Message[]): Image[] {
  return messages.flatMap(({ content }) => content.filter((block): block is Image => block.type === 'image'))
}

/** Price incremental admission using the same file and route image representation as the committed surface. */
function admissionTokens(
  agent: Agent,
  route: CapacityRoute,
  admitted: readonly UserMessage[],
  committed: readonly Message[],
  estimators: typeof import('@deepseek-ai/dsh-token-meter/estimate')
): number | undefined {
  if (!admitted.length) return 0
  const { estimateContent, estimateStructuralBlock } = estimators
  const meter = agent.ctx.get('tokenMeter')
  const llm = agent.ctx.get('llm')
  if (!meter || !llm) return undefined
  let total = 0
  for (const message of admitted) {
    const content = message.content.map((block) => (block.type === 'file' ? { type: 'text' as const, text: llm.fileRequestText(block.attachment) } : block))
    total += meter.estimateMessage({ ...message, content })
  }
  const addedImages = messageImages(admitted)
  if (!addedImages.length) return total
  const { provider, model } = route.config
  const pricing = llm.imageRequestPricing(provider, model)
  if (!pricing) return undefined

  function imageTokens(images: readonly Image[]): number | undefined {
    if (images.length === 0) return 0
    const prices = pricing?.priceImages(images)
    if (!prices || prices.length !== images.length) return undefined
    let tokens = 0
    for (const { visualTokens, text } of prices) {
      if (!isTokenCount(visualTokens) || typeof text !== 'string') return undefined
      tokens += visualTokens + estimateContent([{ type: 'text', text }])
    }
    return isTokenCount(tokens) ? tokens : undefined
  }

  const existingImages = messageImages(committed)
  const oldImages = imageTokens(existingImages)
  const fullImages = imageTokens([...existingImages, ...addedImages])
  if (oldImages === undefined || fullImages === undefined) return undefined
  const addedHeuristic = addedImages.reduce((sum, image) => sum + estimateStructuralBlock(image), 0)
  return total - addedHeuristic + Math.max(0, fullImages - oldImages)
}

/** Resolve the next request against the latest committed surface after the metadata await. */
export async function measureCapacityBudget(
  {
    agent,
    signal,
    admitted,
    target,
    phase = 'pre-step',
    recallTokens = 0,
    systemRebuildTokens: suppliedRebuildTokens,
    marginTokens = 0,
    tools,
  }: CapacityBudgetRequest,
  resolvedRoute?: CapacityRoute
): Promise<CapacityBudget | undefined> {
  const meter = agent.ctx.get('tokenMeter')
  if (!meter || signal.aborted) return undefined
  const selection = target ?? (phase === 'request-error' ? agent.session.requestHeader()?.config : agent.model.current())
  if (!selection || (phase === 'request-error' && admitted.length > 0)) return undefined
  // A pre-step selection contains route/effort; caps resolve from the current instance and target defaults.
  const route = resolvedRoute ?? (await resolveCapacityRoute(agent, signal, selection, phase === 'pre-step'))
  if (!route || !sameRoute(selection, route.config) || signal.aborted) return undefined
  try {
    const estimators = await import('@deepseek-ai/dsh-token-meter/estimate')
    const { session } = agent
    // The driver has already assembled this step. Its eventual refresh is not
    // visible here, so never request another provider pass just to estimate it.
    if (signal.aborted || !sameRoute(route.config, agent.model.current())) return undefined
    const rebuildKnown = suppliedRebuildTokens !== undefined
    if (!rebuildKnown && !session.requestHeader()) return undefined
    const systemRebuildTokens = suppliedRebuildTokens ?? 0
    const header = capacityHeader(agent, route, tools)
    if (!header) return undefined
    const measurement = meter.measure(session, header)
    const committed = session.deriveMessages()
    const committedById = new Map(committed.map((message) => [message.id, message]))
    if (admitted.some((message) => committedById.has(message.id) && !isDeepStrictEqual(committedById.get(message.id), message))) return undefined
    // A caller may race the admission boundary. Identified messages already priced by the
    // committed surface must not be added again, and ambiguous duplicate new IDs fail closed.
    const pending = admitted.filter(({ id }) => !committedById.has(id))
    if (new Set(pending.map(({ id }) => id)).size !== pending.length) return undefined
    const admittedTokens = admissionTokens(agent, route, pending, committed, estimators)
    if (!isTokenCount(admittedTokens)) return undefined
    const systemSeqs = new Set(session.surface.systemNodes.map(({ seq }) => seq))
    const systemTokens = measurement.nodes.reduce((sum, node) => sum + (systemSeqs.has(node.seq) ? node.tokens : 0), 0)
    const toolTokens = estimators.estimateToolsTokens(header)
    const committedTokens = Math.max(measurement.totalTokens, measurement.surfaceTokens + toolTokens)
    const budget = calculateBudget({
      window: route.window,
      outputTokens: route.outputTokens,
      systemTokens,
      toolTokens,
      marginTokens,
      measuredTokens: committedTokens,
      admittedTokens,
      recallTokens,
      rebuildTokens: systemRebuildTokens,
    })
    if (!budget || signal.aborted || session.seq !== measurement.logRevision) return undefined
    const pricingKey = capacityPricingKey(route.config, route.window, route.outputTokens)
    return {
      ...budget,
      route,
      measurement,
      pricingKey,
      committedTokens,
      admittedTokens,
      recallTokens,
      systemRebuildTokens,
      rebuildKnown,
      systemTokens,
      toolTokens,
    }
  } catch {
    return undefined
  }
}

export function capacityPricingKey({ provider, model, reasoningEffort }: ModelSelection, window: number, outputTokens: number): string {
  return JSON.stringify(['dsh-meter-v1', provider, model, reasoningEffort, window, outputTokens])
}
