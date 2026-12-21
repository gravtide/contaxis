import type { Context } from '@deepseek-ai/cordis'
import CordisGroup from '@deepseek-ai/cordis-plugin-group'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { loadContaxis, managedDefinition } from './contaxis-fixture'
import { type DshFixture, send, withDshFixture } from './dsh-fixture'

export type ReadArgs = { readonly file_path: string; readonly offset?: number; readonly limit?: number }

export type ReadTrace =
  | { readonly kind: 'observed'; readonly target: FsTarget; readonly observation: FsObservation; readonly actor: object | undefined }
  | { readonly kind: 'result'; readonly execution: Readonly<ToolExecution>; readonly result: Readonly<ToolExecutionResult> }
  | { readonly kind: 'event'; readonly session: Session; readonly event: SessionEvent<'tool/call' | 'tool/result'> }

interface ReadCaps {
  readonly readLimit?: number
  readonly readMaxLineLength?: number
  readonly readMaxBytes?: number
  readonly readStreamMinSize?: number
}

export async function mountReadFixture(ctx: Context, workspace: string, caps: ReadCaps = {}): Promise<ReadTrace[]> {
  await ctx.plugin(LocalFileSystem, { cwd: workspace })
  await ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
  await ctx.plugin(toolFs, { ...caps, read: true, readImage: false, write: false, edit: false, applyPatch: false })
  const trace: ReadTrace[] = []
  ctx.on('fs/observed', (target, observation, actor) => {
    trace.push({ kind: 'observed', target, observation, actor })
  })
  ctx.on('tools/result', (execution, result) => {
    if (execution.name === 'read') trace.push({ kind: 'result', execution, result })
    return undefined
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call' || event.type === 'tool/result') trace.push({ kind: 'event', session, event })
  })
  return trace
}

export interface ReadFixture extends DshFixture {
  readonly trace: readonly ReadTrace[]
}

export async function withReadFixture(run: (fixture: ReadFixture) => Promise<void>, caps: ReadCaps = {}) {
  await withDshFixture(async (fixture) => {
    const trace = await mountReadFixture(fixture.ctx, fixture.workspace, caps)
    await run({ ...fixture, trace })
  })
}

export async function readFileThroughAgent(model: DshFixture['model'], agent: Agent, args: ReadArgs, prompt = 'Read the file') {
  model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: args } })
  await send(agent, prompt)
}

export const nativeReadPreset = 'fixture-native-read'
export const controlledReadPreset = 'fixture-controlled-read'

/** Register two retained, isolated compaction compositions over the same local read fixture. */
export async function registerReadPresets(ctx: Context, { localManagement = true }: { readonly localManagement?: boolean } = {}) {
  await loadContaxis(ctx)
  Object.assign(ctx.loader.builtins, {
    'fixture-group': CordisGroup,
    'fixture-compaction': BasicCompactionEngine,
    'fixture-tool-result-pruner': ToolResultPruner,
  })
  const control: PresetDefinition = {
    id: controlledReadPreset,
    plugins: [
      {
        id: 'compaction',
        name: 'cordis:fixture-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [{ id: 'engine', name: 'cordis:fixture-compaction', config: { auto: false } }],
      },
      { ...managedDefinition.plugins[0], config: { localManagement } },
    ],
  }
  const native: PresetDefinition = {
    id: nativeReadPreset,
    plugins: [
      {
        id: 'compaction',
        name: 'cordis:fixture-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'engine', name: 'cordis:fixture-compaction', config: { auto: true } },
          { id: 'pruner', name: 'cordis:fixture-tool-result-pruner' },
        ],
      },
      ...managedDefinition.plugins,
    ],
  }
  await ctx.agentPresets.register(native)
  await ctx.agentPresets.register(control)
}

/** A complete, bounded window with a distinctive middle line and enough text for measuring savings. */
export const readFixtureLines: readonly string[] = Array.from({ length: 64 }, (_, index) =>
  index === 31 ? 'unique 🧭 middle' : 'Fixture record ' + String(index + 1) + ' with reproducible diagnostic information and status OK.'
)
