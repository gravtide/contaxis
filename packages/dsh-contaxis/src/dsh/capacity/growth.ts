import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { recordGrowth, type GrowthState } from '../../compaction/pressure'
import type { RequestKey } from '../../session/requests'
import { sessionKeyFromHeader } from '../../session/session-log'
import { capacityPricingKey, type CapacityBudget } from './capacity-budget'

type NaturalInput = SessionEvent<'user/message' | 'tool/result'>
type Config = SessionEvent<'request/header'>['data']['header']['config']

interface Step {
  readonly request: RequestKey
  readonly inputs: NaturalInput[]
  readonly calls: Map<number, SessionEvent<'tool/call'>>
}

interface State {
  cursor: number
  header?: Config
  context?: SessionEvent<'request/context'>['data']
  step?: Step
  pendingTools: NaturalInput[]
  readonly seenIds: Map<string, number>
  confirmed?: GrowthState
}

function sameRequest(a: RequestKey, b: RequestKey): boolean {
  return a.turn === b.turn && a.step === b.step
}

function messageOf(event: NaturalInput) {
  return event.type === 'user/message' ? event.data : event.data.message
}

function isTextOnly(message: ReturnType<typeof messageOf>): boolean {
  return message.content.every(({ type }) => type === 'text')
}

function fresh(state: State, input: NaturalInput): boolean {
  const { id } = messageOf(input)
  const prior = state.seenIds.get(id)
  if (prior !== undefined && prior < input.seq) return false
  state.seenIds.set(id, input.seq)
  return true
}

/**
 * Rebuild confirmed growth from the DSH journal. Preview uses the current first
 * admission plus at most two recent compatible settled steps; it commits nothing.
 */
export function createGrowthTracker(ctx: Context, options: { readonly maxAgeTurns?: number; readonly excludeToolNames?: readonly string[] } = {}) {
  const sessions = new WeakMap<Session, State>()
  const excluded = new Set(options.excludeToolNames ?? [])
  const maxAgeTurns = options.maxAgeTurns ?? 12

  async function sync(agent: Agent, signal: AbortSignal): Promise<State | undefined> {
    const { session } = agent
    const meter = ctx.get('tokenMeter')
    if (!meter || signal.aborted) return undefined
    const previous = sessions.get(session)
    const state: State = previous ? { ...previous, pendingTools: [...previous.pendingTools] } : { cursor: 0, pendingTools: [], seenIds: new Map() }
    if (state.step) state.step = { ...state.step, inputs: [...state.step.inputs], calls: new Map(state.step.calls) }
    const end = session.seq
    const owner = sessionKeyFromHeader(session.header, session.inheritedEventCount)
    try {
      while (state.cursor < end && !signal.aborted) {
        const to = Math.min(end, state.cursor + 256)
        const events = await session.readEvents(SessionLogOffset(state.cursor), SessionLogOffset(to))
        if (events.length !== to - state.cursor) return undefined
        for (const event of events) {
          if (event.seq !== state.cursor++) return undefined
          switch (event.type) {
            case 'request/header':
              state.header = event.data.header.config
              break
            case 'request/context':
              state.context = event.data
              break
            case 'step/start':
              state.step = { request: event.data, inputs: state.pendingTools, calls: new Map() }
              state.pendingTools = []
              break
            case 'user/message':
              if (event.surfaceOp === 'append' && event.data.source.kind === 'user' && fresh(state, event) && event.seq >= session.inheritedEventCount) {
                state.step?.inputs.push(event)
              }
              break
            case 'tool/call':
              if (state.step && sameRequest(state.step.request, event.data)) state.step.calls.set(event.seq, event)
              break
            case 'tool/result': {
              const [source] = event.sourceEventSeqs ?? []
              const call = state.step?.calls.get(source)
              if (
                event.surfaceOp === 'append' &&
                event.seq >= session.inheritedEventCount &&
                event.sourceEventSeqs?.length === 1 &&
                call?.data.callId === event.data.message.toolCallId &&
                sameRequest(call.data, event.data) &&
                !excluded.has(call.data.name) &&
                fresh(state, event)
              )
                state.pendingTools.push(event)
              break
            }
            case 'assistant/message': {
              const { step, header, context } = state
              if (!step || !sameRequest(step.request, event.data) || event.data.interrupted || event.surfaceOp !== 'append') break
              if (
                !header ||
                !context?.contextWindow ||
                context.provider !== header.provider ||
                context.model !== header.model ||
                event.data.message.source.provider !== header.provider ||
                event.data.message.source.model !== header.model
              ) {
                state.confirmed = undefined
                break
              }
              const pricingKey = capacityPricingKey(header, context.contextWindow, header.maxTokens ?? 0)
              if (state.confirmed?.pricingKey !== pricingKey) state.confirmed = undefined
              const inputs = step.inputs.map(messageOf)
              // Restoring attachment estimates would require the original route/batch prices.
              if (!inputs.length || inputs.some((message) => !isTextOnly(message))) break
              state.confirmed = recordGrowth(state.confirmed, {
                session: owner,
                request: step.request,
                pricingKey,
                inputSeqs: step.inputs.map(({ seq }) => seq),
                tokens: inputs.reduce((sum, message) => sum + meter.estimateMessage(message), 0),
                outcome: 'returned',
              })
              break
            }
            case 'step/end':
              state.step = undefined
              break
            case 'turn/end':
            case 'session/end-seed':
              state.step = undefined
              state.pendingTools = []
              break
          }
        }
      }
      if (signal.aborted || session.seq !== end) return undefined
      if ((sessions.get(session)?.cursor ?? -1) < state.cursor) sessions.set(session, state)
      return state
    } catch {
      return undefined
    }
  }

  return {
    async read(agent: Agent, signal: AbortSignal): Promise<GrowthState | undefined> {
      return (await sync(agent, signal))?.confirmed
    },
    async preview(
      agent: Agent,
      signal: AbortSignal,
      request: RequestKey,
      budget: CapacityBudget,
      admitted: readonly UserMessage[]
    ): Promise<readonly number[]> {
      const state = await sync(agent, signal)
      if (!state || budget.measurement.logRevision !== agent.session.seq) return []
      const { confirmed } = state
      const recent =
        confirmed?.pricingKey === budget.pricingKey
          ? confirmed.samples.filter((_, index) => {
              const age = request.turn - (confirmed.sampleTurns?.[index] ?? confirmed.request.turn)
              return age >= 0 && age <= maxAgeTurns
            })
          : []
      if (confirmed && (request.turn < confirmed.request.turn || (request.turn === confirmed.request.turn && request.step <= confirmed.request.step)))
        return recent

      const inputs = state.step && sameRequest(state.step.request, request) ? state.step.inputs : state.pendingTools
      const natural = admitted.filter(({ id, source }) => source.kind === 'user' && !state.seenIds.has(id))
      if (new Set(natural.map(({ id }) => id)).size !== natural.length) return recent
      const freshMessages = [...inputs.map(messageOf), ...natural]
      const meter = ctx.get('tokenMeter')
      if (!meter || !freshMessages.length || freshMessages.some((message) => !isTextOnly(message))) return recent
      return [...recent.slice(-2), freshMessages.reduce((sum, message) => sum + meter.estimateMessage(message), 0)]
    },
  }
}
