import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { send, withDshFixture } from './dsh-fixture'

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

type BaseFixture = Parameters<Parameters<typeof withDshFixture>[0]>[0]

export async function withReadFixture(run: (fixture: BaseFixture & { readonly trace: readonly ReadTrace[] }) => Promise<void>, caps: ReadCaps = {}) {
  await withDshFixture(async (fixture) => {
    const trace = await mountReadFixture(fixture.ctx, fixture.workspace, caps)
    await run({ ...fixture, trace })
  })
}

export async function readFileThroughAgent(model: BaseFixture['model'], agent: Agent, args: ReadArgs, prompt = 'Read the file') {
  model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: args } })
  await send(agent, prompt)
}
