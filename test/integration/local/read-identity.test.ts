import type { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { managedDefinition, read } from '../../support/contaxis-fixture'
import { FixtureCompaction, send, withDshFixture } from '../../support/dsh-fixture'
import { controlledReadPreset, readFileThroughAgent, readFixtureLines, registerReadPresets } from '../../support/read-fixture'

const readOnly = { write: false, edit: false, readImage: false, applyPatch: false }

// Use the same read behavior and wire shape, but register it from a different Cordis plugin.
const delegatedRead = {
  ...toolFs,
  name: 'fixture-delegated-read',
  apply(ctx: Context, config: toolFs.Config) {
    toolFs.apply(ctx, config)
  },
}

it.each(['unowned-global', 'disabled-provider', 'other-preset', 'preset-shadow', 'agent-shadow'] as const)(
  'keeps full tool results from %s registrations',
  async (mode) => {
    await withDshFixture(async ({ ctx, workspace, create, model }) => {
      await ctx.plugin(LocalFileSystem, { cwd: workspace })
      await ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
      await registerReadPresets(ctx, { localManagement: true })
      Object.assign(ctx.loader.builtins, { 'fixture-official-read': toolFs, 'fixture-delegated-read': delegatedRead, 'fixture-compaction': FixtureCompaction })

      if (mode === 'disabled-provider') await ctx.plugin(toolFs, { ...readOnly, read: false })
      if (mode === 'preset-shadow' || mode === 'agent-shadow') await ctx.plugin(toolFs, readOnly)
      if (mode === 'other-preset') {
        await ctx.agentPresets.register({ id: 'other-read', plugins: [{ id: 'read', name: 'cordis:fixture-official-read', config: readOnly }] })
      }
      if (mode !== 'preset-shadow' && mode !== 'agent-shadow') await ctx.plugin(delegatedRead, readOnly)

      if (mode === 'preset-shadow') {
        await ctx.agentPresets.register({
          id: mode,
          plugins: [
            { ...managedDefinition.plugins[0], config: { localManagement: true } },
            { id: 'compaction', name: 'cordis:fixture-compaction', isolate: { compaction: true }, config: { auto: false } },
            { id: 'read', name: 'cordis:fixture-delegated-read', config: readOnly },
          ],
        })
      }
      const { agent } =
        mode === 'agent-shadow'
          ? await ctx.agents.create({
              sessionId: SessionId(mode),
              agentOptions: { provider: 'fixture', model: 'fixture' },
              async setup(scope) {
                await ctx.agentPresets.mount(scope, controlledReadPreset)
                await scope.plugin(delegatedRead, readOnly)
              },
            })
          : await create(mode, mode === 'preset-shadow' ? mode : controlledReadPreset)

      if (mode === 'preset-shadow' || mode === 'agent-shadow') expect(ctx.tools.get('read', agent)).not.toBe(ctx.tools.get('read'))
      if (mode === 'other-preset') {
        const { agent: other } = await create('foreign-agent', 'other-read')
        expect(ctx.tools.get('read', other)).toBeDefined()
        expect(ctx.tools.get('read', other)).not.toBe(ctx.tools.get('read', agent))
      }
      const file = join(workspace, 'evidence.txt')
      await writeFile(file, readFixtureLines.join('\r\n') + '\r\n')
      await readFileThroughAgent(model, agent, { file_path: file })
      const [first] = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
      await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
      await readFileThroughAgent(model, agent, { file_path: file })
      await send(agent, 'Continue with both reads')

      const events = await agent.session.readEvents()
      const results = events.filter((event) => event.type === 'tool/result')
      expect(results.map(({ surfaceOp }) => surfaceOp)).toEqual(['append', 'append'])
      expect(events.filter((event) => event.type === 'compaction/prune')).toHaveLength(0)
      const request = model.requests.at(-1)
      expect(request?.messages.filter(({ role }) => role === 'tool')).toEqual(results.map(({ data }) => data.message))
    })
  }
)
