import { isDeepStrictEqual } from 'node:util'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { carrierKeyOf, scopeChainOf, scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type { RequestKey } from '../session/requests'

type PreStep = Events['agent/pre-step']
type Step = Parameters<PreStep>[0]
type Enter = Extract<Awaited<ReturnType<PreStep>>, { kind: 'enter' }>

export interface GuardedInput {
  readonly message: UserMessage
  readonly text: string
  readonly valid: () => boolean
}

/** Observe the inbox claim and the outermost pre-step result of this preset revision. */
export function installRequestInputGuard(
  ctx: Context,
  canManage: (agent: Agent) => boolean,
  afterEnter: (step: Step, decision: Enter, input: GuardedInput | undefined) => Promise<void>
): void {
  const preset = scopeOf(ctx)
  const claims = new WeakMap<Agent, { turn: number; messages: UserMessage[] }>()
  const proposals = new WeakMap<Agent, RequestKey>()
  const scopedPrepend = new WeakMap<ScopeKey, number>()
  let active = true
  let revision = 0
  let globalPrepend = 0
  let boundAt = 0
  let unbind: (() => boolean) | undefined

  const owns = (agent: Agent) =>
    active && preset !== undefined && scopeChainOf(agent).includes(preset) && ctx.get('agents')?.get(agent.id) === agent && canManage(agent)
  const latestPrepend = (agent: Agent) => Math.max(globalPrepend, ...scopeChainOf(agent).map((key) => scopedPrepend.get(key) ?? 0))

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

  // Cordis 4.2 declares a boolean here and passes EventOptions at runtime.
  // Returning void observes registration without intercepting it.
  ctx.on(
    'internal/listener',
    function (name, _listener, options: unknown) {
      if (name !== 'agent/pre-step') return
      const flags = options as { prepend?: boolean; global?: boolean } | undefined
      if (options !== true && flags?.prepend !== true) return
      const key = scopeOf(this)
      if (key === undefined || flags?.global) globalPrepend = ++revision
      else scopedPrepend.set(key, ++revision)
    },
    { global: true, prepend: true }
  )

  const preStep: PreStep = async (step, next) => {
    const { agent, signal, turn } = step
    const session = agent.session
    const order = boundAt
    const position = { turn, step: step.step }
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
        if (signal.aborted || !owns(agent) || agent.session !== session || proposals.get(agent) !== position || latestPrepend(agent) > order) return false
        const current = agents?.turnBoundaryOf(session)
        return (
          boundary?.openTurnStartSeq != null &&
          current?.openTurnStartSeq === boundary.openTurnStartSeq &&
          current.lastTurn === turn &&
          (current.lastStepStartSeq === boundary.lastStepStartSeq || current.lastStepBoundary?.kind === 'start') &&
          isDeepStrictEqual(decision.messages, batch)
        )
      }
      if (valid()) input = { message, text: block.text, valid }
    }
    await afterEnter(step, decision, input)
    return decision
  }

  function bind() {
    unbind?.()
    unbind = ctx.on('agent/pre-step', preStep, { prepend: true })
    boundAt = revision
  }

  bind()
  ctx.on('internal/dispatch', (mode, name, args, carrier) => {
    if (mode !== 'waterfall' || name !== 'agent/pre-step') return
    const agent = (args[0] as Step | undefined)?.agent
    // Cordis emits this notification before snapshotting the matching hooks.
    // Rebind only for an affected dispatch in this preset.
    if (agent && carrierKeyOf(carrier) === agent && owns(agent) && latestPrepend(agent) > boundAt) bind()
  })
}
