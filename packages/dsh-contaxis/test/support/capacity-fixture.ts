import type { Context, Plugin } from '@deepseek-ai/cordis'
import CordisGroup from '@deepseek-ai/cordis-plugin-group'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import * as compactCommand from '@deepseek-ai/dsh-command-compact'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { isAgentLoopRequest, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { loadContaxis, managedDefinition } from './contaxis-fixture'
import { withReadFixture, type ReadFixture } from './read-fixture'

export interface CapacityComposition {
  readonly engine: typeof BasicCompactionEngine
  readonly bindPresetPolicy?: boolean
  preparePreset?(fixture: ReadFixture): Promise<PresetDefinition['plugins']>
  readonly preset: Plugin<{ localManagement?: boolean; capacityManagement?: boolean }>
}

export const capacityPresets = {
  native: 'fixture-capacity-native',
  local: 'fixture-capacity-local',
  managed: 'fixture-capacity-managed',
} as const

/** The managed composition is available only when the caller supplies its real modules. */
export async function withCapacityFixture(run: (fixture: ReadFixture) => Promise<void>, managed?: CapacityComposition) {
  await withReadFixture(async (fixture) => {
    const { ctx } = fixture
    await loadContaxis(ctx)
    Object.assign(ctx.loader.builtins, {
      'capacity-group': CordisGroup,
      'capacity-basic': BasicCompactionEngine,
      'capacity-pruner': ToolResultPruner,
      'capacity-compact': compactCommand,
    })

    const group = (engine: string, native: boolean, compact = true): PresetDefinition['plugins'][number] => ({
      id: 'compaction',
      name: 'cordis:capacity-group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'engine', name: engine, config: { auto: native } },
        ...(compact ? [{ id: 'compact', name: 'cordis:capacity-compact' }] : []),
        ...(native ? [{ id: 'pruner', name: 'cordis:capacity-pruner' }] : []),
      ],
    })

    await ctx.agentPresets.register({
      id: capacityPresets.native,
      plugins: [group('cordis:capacity-basic', true), ...managedDefinition.plugins],
    })
    await ctx.agentPresets.register({
      id: capacityPresets.local,
      plugins: [group('cordis:capacity-basic', false), { ...managedDefinition.plugins[0], config: { localManagement: true } }],
    })
    if (managed) {
      ctx.loader.builtins['capacity-engine'] = managed.engine
      ctx.loader.builtins['capacity-preset'] = managed.preset
      const additional = (await managed.preparePreset?.(fixture)) ?? []
      await ctx.agentPresets.register({
        id: capacityPresets.managed,
        plugins: [
          group('cordis:capacity-engine', false, managed.bindPresetPolicy === false),
          ...additional,
          { id: 'contaxis', name: 'cordis:capacity-preset', config: { localManagement: true, capacityManagement: managed.bindPresetPolicy ?? true } },
        ],
      })
    }

    await run(fixture)
  })
}

type RequestTrace =
  | { readonly kind: 'pre-step'; readonly turn: number; readonly step: number; readonly nodeSeqs: readonly number[] }
  | { readonly kind: 'request'; readonly turn: number; readonly step: number; readonly nodeSeqs: readonly number[]; readonly config: LlmCallConfig }
  | { readonly kind: 'stream'; readonly nodeSeqs: readonly number[]; readonly provider: string; readonly model: string }
  | { readonly kind: 'request-error'; readonly turn: number; readonly step: number; readonly code: string }

export function traceCapacityRequests(ctx: Context, agent: Agent) {
  const trace: RequestTrace[] = []
  const nodes = () => [...agent.session.surface.nodes]
  const unsubscribers = [
    ctx.on(
      'agent/pre-step',
      ({ agent: subject, turn, step }, next) => {
        if (subject === agent) trace.push({ kind: 'pre-step', turn, step, nodeSeqs: nodes() })
        return next()
      },
      { prepend: true }
    ),
    ctx.on('agent/request', async ({ agent: subject, turn, step }, next) => {
      const config = await next()
      if (subject === agent) trace.push({ kind: 'request', turn, step, nodeSeqs: nodes(), config })
      return config
    }),
    ctx.on('llm/stream', (request, next) => {
      if (request.sessionId === agent.session.id && isAgentLoopRequest(request)) {
        trace.push({ kind: 'stream', nodeSeqs: nodes(), provider: request.provider, model: request.model })
      }
      return next()
    }),
    ctx.on(
      'agent/request-error',
      ({ agent: subject, turn, step, failure }, next) => {
        if (subject === agent) trace.push({ kind: 'request-error', turn, step, code: failure.code })
        return next()
      },
      { prepend: true }
    ),
  ]
  return {
    trace: trace as readonly RequestTrace[],
    dispose() {
      for (const unsubscribe of unsubscribers) unsubscribe()
    },
  }
}
