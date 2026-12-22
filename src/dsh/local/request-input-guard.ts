import { isDeepStrictEqual } from 'node:util'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'

type PreStep = Events['agent/pre-step']
type Step = Parameters<PreStep>[0]
type Enter = Extract<Awaited<ReturnType<PreStep>>, { kind: 'enter' }>
type Request = Events['agent/request']
type RequestInput = Parameters<Request>[0]
type Waterfall = 'agent/pre-step' | 'agent/request'

export interface GuardedInput {
  readonly message: UserMessage
  readonly text: string
  readonly valid: () => boolean
}

function outermost<K extends Waterfall>(
  ctx: Context,
  event: K,
  owns: (agent: Agent) => boolean,
  { carrierKeyOf, scopeChainOf, scopeOf }: typeof import('@deepseek-ai/dsh-scope')
) {
  const scopedPrepend = new WeakMap<ScopeKey, number>()
  let revision = 0
  let globalPrepend = 0
  let boundAt = 0
  let binding = false
  let listener: Events[K] | undefined
  let unbind: (() => boolean) | undefined

  const latestPrepend = (agent: Agent) => Math.max(globalPrepend, ...scopeChainOf(agent).map((key) => scopedPrepend.get(key) ?? 0))

  // Cordis 4.2 declares a boolean here and passes EventOptions at runtime.
  // Returning void observes registration without intercepting it.
  ctx.on(
    'internal/listener',
    function (name, _listener, options: unknown) {
      if (name !== event || (binding && this.fiber === ctx.fiber)) return
      const flags = options as { prepend?: boolean; global?: boolean } | undefined
      if (options !== true && flags?.prepend !== true) return
      const key = scopeOf(this)
      if (key === undefined || flags?.global) globalPrepend = ++revision
      else scopedPrepend.set(key, ++revision)
    },
    { global: true, prepend: true }
  )

  function bind() {
    if (!listener) return
    binding = true
    try {
      const unsubscribe = ctx.on(event, listener, { prepend: true })
      unbind?.()
      unbind = unsubscribe
      boundAt = revision
    } finally {
      binding = false
    }
  }

  ctx.on('internal/dispatch', (mode, name, args, carrier) => {
    if (mode !== 'waterfall' || name !== event) return
    const agent = (args[0] as Step | undefined)?.agent
    // Cordis emits this notification before snapshotting the matching hooks.
    // Rebind only for an affected dispatch in this preset.
    if (agent && carrierKeyOf(carrier) === agent && owns(agent) && latestPrepend(agent) > boundAt) bind()
  })

  return {
    register(callback: Events[K]) {
      listener = callback
      bind()
    },
    capture(agent: Agent) {
      const order = boundAt
      return () => latestPrepend(agent) <= order
    },
  }
}

/** Observe the inbox claim and the outermost pre-step result of this preset revision. */
export async function installRequestInputGuard(
  ctx: Context,
  canManage: (agent: Agent) => boolean,
  afterEnter: (step: Step, decision: Enter, input: GuardedInput | undefined) => Promise<void>
) {
  // The observation-only Bundle can load without DSH scope services.
  const scopes = await import('@deepseek-ai/dsh-scope').catch(() => undefined)
  if (!scopes) return undefined
  const { scopeOf, scopeParentOf } = scopes
  const preset = scopeOf(ctx)
  const claims = new WeakMap<Agent, { turn: number; messages: UserMessage[] }>()
  const proposals = new WeakMap<Agent, Pick<Step, 'turn' | 'step' | 'signal' | 'modelSelection'>>()
  const requests = new WeakMap<Agent, { position: RequestInput; valid: () => boolean }>()
  let active = true
  const owns = (agent: Agent) =>
    active && preset !== undefined && scopeParentOf(agent) === preset && ctx.get('agents')?.get(agent.id) === agent && canManage(agent)
  const preSteps = outermost(ctx, 'agent/pre-step', owns, scopes)
  const requestOrder = outermost(ctx, 'agent/request', owns, scopes)

  ctx.effect(() => () => {
    active = false
  })
  ctx.on('agent/inbox/claimed', ({ agent, turn, message }) => {
    if (!owns(agent) || message.source.kind !== 'user') return
    let claim = claims.get(agent)
    if (claim?.turn !== turn) {
      claim = { turn, messages: [] }
      claims.set(agent, claim)
    }
    claim.messages.push(structuredClone(message))
  })

  preSteps.register(async (step, next) => {
    const { agent, signal, turn } = step
    const session = agent.session
    const ordered = preSteps.capture(agent)
    const position = { turn, step: step.step, signal, modelSelection: { ...step.modelSelection } }
    const claim = claims.get(agent)
    proposals.set(agent, position)
    claims.delete(agent)
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    const ordinary = decision.messages.filter(({ source }) => source.kind === 'user')
    const [message] = ordinary
    const block = message?.content[0]
    let input: GuardedInput | undefined
    if (
      claim?.turn === turn &&
      claim.messages.length === 1 &&
      ordinary.length === 1 &&
      decision.messages.every(({ source: { kind } }: { source: { kind: string } }) => kind === 'user' || kind === 'runtime-context') &&
      message.role === 'user' &&
      message.content.length === 1 &&
      block?.type === 'text' &&
      isDeepStrictEqual(message, claim.messages[0])
    ) {
      const batch = structuredClone(decision.messages)
      const agents = ctx.get('agents')
      const boundary = agents?.turnBoundaryOf(session)
      const valid = () => {
        if (signal.aborted || !owns(agent) || agent.session !== session || proposals.get(agent) !== position || !ordered()) return false
        const current = agents?.turnBoundaryOf(session)
        if (boundary?.openTurnStartSeq == null || current?.openTurnStartSeq !== boundary.openTurnStartSeq || current.lastTurn !== turn) return false
        if (current.lastStepStartSeq !== boundary.lastStepStartSeq) {
          const request = requests.get(agent)
          if (
            current.lastStepBoundary?.kind !== 'start' ||
            request?.position.turn !== turn ||
            request.position.step !== position.step ||
            request.position.signal !== signal ||
            !request.valid()
          )
            return false
        }
        return isDeepStrictEqual(decision.messages, batch)
      }
      if (valid()) input = { message, text: block.text, valid }
    }
    await afterEnter(step, decision, input)
    return decision
  })

  return {
    registerRequest(listener: Request) {
      requestOrder.register(function (input, next) {
        const { agent } = input
        const ordered = requestOrder.capture(agent)
        const selection = proposals.get(agent)?.modelSelection
        let verified: { readonly config: LlmCallConfig; readonly snapshot: LlmCallConfig } | undefined
        requests.set(agent, { position: input, valid: () => !!verified && ordered() && isDeepStrictEqual(verified.config, verified.snapshot) })
        return listener.call(this, input, async () => {
          const config = await next()
          if (selection?.provider === config.provider && selection.model === config.model && selection.reasoningEffort === config.reasoningEffort)
            verified = { config, snapshot: { ...config } }
          return config
        })
      })
    },
  }
}
