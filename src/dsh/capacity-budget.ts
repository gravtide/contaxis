import { assembleContextFor, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, LlmCallConfig, Message, ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { isDeepStrictEqual } from 'node:util'
import { calculateBudget, isTokenCount, type ContextBudget } from '../context/budget'

export interface CapacityRoute {
  readonly window: number
  readonly outputTokens: number
  readonly config: LlmCallConfig
  readonly adapterDefaults: EpochHeader['adapterDefaults']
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
    return { window, outputTokens, config: prepared.config, adapterDefaults: prepared.adapterDefaults }
  } catch {
    return undefined
  }
}

export function sameRoute(config: ModelSelection, selection: Readonly<ModelSelection> | undefined): boolean {
  return config.provider === selection?.provider && config.model === selection.model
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
  const previous = current?.tools ?? []
  const known = new Set(previous.map((tool) => JSON.stringify(tool)))
  const combined = [...previous, ...declared.filter((tool) => !known.has(JSON.stringify(tool)))]
  return combined.length ? { ...header, tools: combined } : header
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
export async function measureCapacityBudget({
  agent,
  signal,
  admitted,
  target,
  phase = 'pre-step',
  recallTokens = 0,
  systemRebuildTokens: suppliedRebuildTokens,
  marginTokens = 0,
  tools,
}: CapacityBudgetRequest): Promise<CapacityBudget | undefined> {
  const meter = agent.ctx.get('tokenMeter')
  if (!meter || signal.aborted) return undefined
  const selection = target ?? (phase === 'request-error' ? agent.session.requestHeader()?.config : agent.model.current())
  if (!selection || (phase === 'request-error' && admitted.length > 0)) return undefined
  // A pre-step selection contains route/effort; caps resolve from the current instance and target defaults.
  const route = await resolveCapacityRoute(agent, signal, selection, phase === 'pre-step')
  if (!route || !sameRoute(selection, route.config) || signal.aborted) return undefined
  try {
    const estimators = await import('@deepseek-ai/dsh-token-meter/estimate')
    const { session } = agent
    // The host can supply a verified preview of its captured assembly. Otherwise preview
    // through DSH to include dynamic/system tool guidance even on the first step.
    const prompt = agent.ctx.get('systemPrompt')
    const assembly =
      suppliedRebuildTokens === undefined && prompt ? await prompt.assemble({ ...assembleContextFor(agent, signal), modelSelection: selection }) : undefined
    if (signal.aborted || !sameRoute(route.config, agent.model.current())) return undefined
    const systemRebuildTokens =
      suppliedRebuildTokens ?? assembly?.systemUpdates(phase === 'request-error').reduce((sum, { message }) => sum + meter.estimateMessage(message), 0)
    if (systemRebuildTokens === undefined) return undefined
    const header = capacityHeader(agent, route, tools ?? assembly?.tools)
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
    return { ...budget, route, measurement, pricingKey, committedTokens, admittedTokens, recallTokens, systemRebuildTokens, systemTokens, toolTokens }
  } catch {
    return undefined
  }
}

export function capacityPricingKey({ provider, model, reasoningEffort }: ModelSelection, window: number, outputTokens: number): string {
  return JSON.stringify(['dsh-meter-v1', provider, model, reasoningEffort, window, outputTokens])
}
