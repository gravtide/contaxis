import { Context, symbols, type Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'

export type LocalManagementStatus =
  | 'off'
  | 'ready'
  | 'blocked: preset scope unknown'
  | 'blocked: competing compaction or pruning'
  | 'blocked: no isolated manual compaction'
  | 'blocked: metering or persistence unavailable'

type ManagementAccess =
  | { readonly status: 'ready'; readonly engine: Context['compaction'] }
  | { readonly status: Exclude<LocalManagementStatus, 'ready'>; readonly engine?: undefined }

function isManualCompaction(engine: unknown): boolean {
  return (engine as Pick<BasicCompactionEngine, 'config'> | undefined)?.config?.auto === false
}

function withinFiber(fiber: Fiber, root: Fiber): boolean {
  for (let current = fiber; ; current = current.parent.fiber) {
    if (current === root) return true
    if (current.parent.fiber === current) return false
  }
}

export function localManagementAccess(ctx: Context, agent: Agent, enabled: boolean): ManagementAccess {
  if (!enabled) return { status: 'off' }

  const root = ctx[Context.root]
  const registry = root.get('agentPresets')
  const store = root.reflect.store
  const registryFiber = store[root[Context.isolate].agentPresets]?.ctx.fiber
  const presetFiber = ctx.fiber.entry?.parent.tree.ctx.fiber
  if (!registry || !registryFiber || !presetFiber || presetFiber.parent.fiber !== registryFiber || root.get('agents')?.get(agent.id) !== agent) {
    return { status: 'blocked: preset scope unknown' }
  }
  const engine = registry.serviceFor(agent, 'compaction')
  if (!engine || !isManualCompaction(engine)) return { status: 'blocked: no isolated manual compaction' }
  if (registry.serviceFor(agent, 'toolResultPruner')) return { status: 'blocked: competing compaction or pruning' }
  const engineInstance = (engine as typeof engine & { [symbols.original]?: typeof engine })[symbols.original] ?? engine

  // serviceFor returns the first match in the retained revision. Check every provider
  // in that revision, and treat providers outside proven preset scopes as competitors.
  let ownsEngine = false
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key]
    if (!impl || (impl.name !== 'compaction' && impl.name !== 'toolResultPruner')) continue
    const fiber = impl.ctx.fiber
    if (withinFiber(fiber, presetFiber)) {
      if (
        impl.name !== 'compaction' ||
        impl.value !== engineInstance ||
        ownsEngine ||
        root[Context.isolate].compaction === key ||
        !impl.ctx.get('compaction')
      ) {
        return { status: 'blocked: competing compaction or pruning' }
      }
      ownsEngine = true
    } else {
      const otherPreset = fiber.entry?.parent.tree.ctx.fiber
      const exposed = key === root[Context.isolate][impl.name] || key === agent.ctx[Context.isolate][impl.name]
      if (!exposed && otherPreset?.parent.fiber === registryFiber && withinFiber(fiber, otherPreset) && !withinFiber(fiber, agent.ctx.fiber)) continue
      if (impl.name === 'toolResultPruner' || !isManualCompaction(impl.value)) return { status: 'blocked: competing compaction or pruning' }
    }
  }
  if (!ownsEngine) return { status: 'blocked: preset scope unknown' }

  const { session } = agent
  const requiredServices = ['tokenMeter', 'sessionPersistence', 'sessionData', 'sessions'] as const
  const unavailable = requiredServices.some((name) => !ctx.get(name) || ctx[Context.isolate][name] !== agent.ctx[Context.isolate][name])
  if (unavailable || ctx.get('sessions')?.get(session.id) !== session) {
    return { status: 'blocked: metering or persistence unavailable' }
  }
  return { status: 'ready', engine }
}
