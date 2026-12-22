import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { createQuestionObservation } from './question-observation'

interface PresetBinding {
  readonly ctx: Context
  readonly canManage: (agent: Agent) => boolean
}

export interface QuestionOwner {
  readonly agent: Agent
  readonly preset: Context
}

const services = new WeakMap<Session, QuestionService>()

export function questionServiceFor(session: Session): QuestionService | undefined {
  return services.get(session)
}

/** Host-owned routing for retained preset revisions, loaded even when DSH's question services are absent. */
export function createQuestionService(ctx: Context) {
  const bindings = new Set<PresetBinding>()
  let scopes: { readonly scopeOf: typeof scopeOf; readonly scopeParentOf: typeof scopeParentOf } | undefined
  let ready: Promise<void> | undefined
  let observation: Promise<Awaited<ReturnType<typeof createQuestionObservation>> | undefined> | undefined

  function owner(session: Session): QuestionOwner | undefined {
    const agent = ctx.get('agents')?.get(session.id)
    if (!agent || agent.session !== session || !scopes) return undefined
    const scope = scopes.scopeOf(agent.ctx)
    const parent = scope && scopes.scopeParentOf(scope)
    if (!parent) return undefined
    let match: PresetBinding | undefined
    for (const binding of bindings) {
      if (scopes.scopeOf(binding.ctx) !== parent) continue
      try {
        if (!binding.canManage(agent)) continue
      } catch {
        return undefined
      }
      if (match) return undefined
      match = binding
    }
    if (match) return { agent, preset: match.ctx }
  }

  const service = {
    owner,
    async result(session: Session, event: import('@deepseek-ai/dsh-session').SessionEvent<'tool/result'>, signal?: AbortSignal) {
      return owner(session) ? (await observation)?.result(session, event, signal) : undefined
    },
    async late(session: Session, event: import('@deepseek-ai/dsh-session').SessionEvent<'user/message'>, signal?: AbortSignal) {
      return owner(session) ? (await observation)?.late(session, event, signal) : undefined
    },
    attachPreset(preset: Context, canManage: (agent: Agent) => boolean): () => void {
      if (preset[Context.root] !== ctx[Context.root]) return () => {}
      const binding = { ctx: preset, canManage }
      bindings.add(binding)
      function remember(session: Session) {
        if (owner(session)) services.set(session, service)
      }
      ready ??= import('@deepseek-ai/dsh-scope').then(
        (helpers) => {
          scopes = helpers
        },
        () => {}
      )
      observation ??= import('./question-observation').then(({ createQuestionObservation }) => createQuestionObservation(ctx, owner)).catch(() => undefined)
      const created = preset.on('agent/created', async ({ agent }) => {
        await ready
        await observation
        remember(agent.session)
        return undefined
      })
      const selected = preset.on('session/event', (session, event) => {
        if (event.type === 'agent-preset/selected') remember(session)
      })
      void ready.then(() => {
        if (bindings.has(binding)) for (const agent of ctx.get('agents')?.list() ?? []) remember(agent.session)
      })
      return () => {
        bindings.delete(binding)
        created()
        selected()
      }
    },
  }
  ctx.on('session/disposed', (session) => {
    if (services.get(session) === service) services.delete(session)
  })
  ctx.effect(() => async () => {
    bindings.clear()
    await (await observation)?.dispose()
  })
  return service
}

export type QuestionService = ReturnType<typeof createQuestionService>

declare module '@deepseek-ai/cordis' {
  interface Context {
    contaxisQuestions: QuestionService
  }
}
