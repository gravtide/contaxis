import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { historyToolName } from '../../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read, readCommands } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../support/read-fixture'

const reviewTool = 'contaxis_request_compaction'
const managedTools = [reviewTool, historyToolName] as const
const recallHints = {
  [capacityPresets.native]: undefined,
  [capacityPresets.local]: '#event block [start,end)',
  [capacityPresets.managed]: '#event block [start,end)',
} as const
const signal = () => new AbortController().signal

function managedPresetRevision(id: string, capacity: boolean): PresetDefinition {
  return {
    id,
    plugins: [
      {
        id: 'compaction',
        name: 'cordis:capacity-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'engine', name: capacity ? 'cordis:capacity-engine' : 'cordis:capacity-basic', config: { auto: false } },
          ...(capacity ? [] : [{ id: 'compact', name: 'cordis:capacity-compact' }]),
        ],
      },
      {
        id: 'contaxis',
        name: 'cordis:capacity-preset',
        config: capacity ? { localManagement: true, capacityManagement: true } : { localManagement: true },
      },
    ],
  }
}

it('keeps native, local-only and fully managed live sessions isolated in one host', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const native = (await create('isolation-native', capacityPresets.native)).agent
      const local = (await create('isolation-local', capacityPresets.local)).agent
      const managed = (await create('isolation-managed', capacityPresets.managed)).agent
      const sessions: [Agent, keyof typeof recallHints][] = [
        [native, capacityPresets.native],
        [local, capacityPresets.local],
        [managed, capacityPresets.managed],
      ]

      for (const [agent, presetId] of sessions) {
        const catalog = ctx.commands.list(agent)
        expect(catalog.find(({ name }) => name === 'ctx')?.input).toBeUndefined()
        expect(catalog.find(({ name }) => name === 'probe')?.input).toBeUndefined()
        expect(catalog.find(({ name }) => name === 'recall')?.input?.hint).toBe(recallHints[presetId])
        expect(ctx.commands.find(agent, 'ctx')?.recordInput).toBe(false)
        expect(ctx.commands.find(agent, 'probe')?.recordInput).toBe(false)
        if (presetId !== capacityPresets.native) expect(ctx.commands.find(agent, 'recall')?.recordInput).toBe(false)
        expect(catalog.some(({ name }) => name === 'compact')).toBe(true)
        expect(ctx.commands.find(agent, 'compact')).toBeDefined()
      }

      for (const name of managedTools) {
        expect(ctx.tools.get(name, managed)).toBeDefined()
        expect(ctx.tools.get(name, local)).toBeUndefined()
        expect(ctx.tools.get(name, native)).toBeUndefined()
        expect(ctx.tools.get(name)).toBeUndefined()
      }

      for (const [agent, presetId] of sessions) {
        const start = model.requests.length
        await send(agent, 'Report the active preset without calling a tool.')
        const requests = model.requests.slice(start)
        expect(requests).toHaveLength(1)
        const [request] = requests
        assert.ok(request)
        expect(request.sessionId).toBe(agent.session.id)
        expect(request.toolNames).toContain('read')
        expect(request.toolNames.every((name) => ctx.tools.get(name, agent) !== undefined)).toBe(true)
        for (const name of managedTools) {
          expect(request.toolNames.includes(name)).toBe(presetId === capacityPresets.managed)
        }
      }

      const modelCalls = model.requests.length
      const nativeView = await readCommands(ctx, native)
      const localView = await readCommands(ctx, local)
      const managedView = await readCommands(ctx, managed)
      expect(model.requests).toHaveLength(modelCalls)
      expect(nativeView.status).toContain('Local management off.')
      expect(localView.status).toContain('Local management ready.')
      expect(managedView.status).toContain('Local management ready.')
      expect(nativeView.status).not.toContain('Capacity management')
      expect(localView.status).not.toContain('Capacity management')
      expect(managedView.status).toContain('Capacity management ready.')

      expect(ctx.commands.find(native, 'recall')).toBeUndefined()
      const nativeArgs = await ctx.commands.execute(native, '/ctx extra', [], signal())
      expect(nativeArgs?.result).toMatchObject({ kind: 'error', text: 'Contaxis: /ctx does not take arguments.' })
      const localRecallUsage = await ctx.commands.execute(local, '/recall', [], signal())
      expect(localRecallUsage?.result).toMatchObject({ kind: 'error', text: 'Contaxis: Use /recall #18 0 [6,15). Run /probe to see recallable ranges.' })

      const file = 'isolation-record.txt'
      await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
      await readFileThroughAgent(model, managed, { file_path: file }, 'Read the isolation record')
      const original = (await managed.session.readEvents()).find(({ type }) => type === 'tool/result')
      assert.ok(original?.type === 'tool/result')
      await expect.poll(() => read(ctx, managed.session).presented.get(original.seq)?.complete).toBe(true)

      const untouched = [native, local].map((agent) => ({
        agent,
        nodes: [...agent.session.surface.nodes],
        messages: structuredClone(agent.session.deriveMessages()),
        boundary: agent.session.seq,
      }))
      const beforeCompact = model.requests.length
      const compact = await ctx.commands.execute(managed, '/compact', [], signal())
      expect(compact?.result.kind, compact?.result.text).toBe('success')
      expect(compact?.result.text).toContain('Compacted')
      expect(model.requests).toHaveLength(beforeCompact)
      const events = await managed.session.readEvents()
      expect(events.some(({ type }) => type === 'compaction/start')).toBe(true)
      expect(events.some(({ type }) => type === 'compaction/summary')).toBe(true)
      expect(managed.session.surface.nodes).not.toContain(original.seq)

      for (const { agent, nodes, messages, boundary } of untouched) {
        expect(agent.session.surface.nodes).toEqual(nodes)
        expect(agent.session.deriveMessages()).toEqual(messages)
        expect(await agent.session.readEvents(boundary)).toEqual([])
      }
    },
    { engine: ContaxisEngine, preset }
  )
})

it('keeps old and replacement sessions on the managed preset revision each joined', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const presetId = 'fixture-m5-revisable-managed'
      const retire = await ctx.agentPresets.register(managedPresetRevision(presetId, true))
      const old = (await create('revision-old', presetId)).agent

      const file = 'revision-record.txt'
      await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
      await readFileThroughAgent(model, old, { file_path: file }, 'Read the revision record')
      const original = (await old.session.readEvents()).find(({ type }) => type === 'tool/result')
      assert.ok(original?.type === 'tool/result')
      await expect.poll(() => read(ctx, old.session).presented.get(original.seq)?.complete).toBe(true)

      await retire()
      await ctx.agentPresets.register(managedPresetRevision(presetId, false))
      const fresh = (await create('revision-new', presetId)).agent

      const statusText = async (agent: Agent) => (await ctx.commands.execute(agent, '/ctx', [], signal()))?.result.text ?? ''
      expect(await statusText(old)).toContain('Capacity management ready.')
      expect(await statusText(fresh)).not.toContain('Capacity management')
      for (const name of managedTools) {
        expect(ctx.tools.get(name, old)).toBeDefined()
        expect(ctx.tools.get(name, fresh)).toBeUndefined()
      }

      for (const [agent, managed] of [
        [old, true],
        [fresh, false],
      ] as const) {
        const start = model.requests.length
        await send(agent, 'Report the active preset without calling a tool.')
        const requests = model.requests.slice(start)
        expect(requests).toHaveLength(1)
        const [request] = requests
        assert.ok(request)
        expect(request.sessionId).toBe(agent.session.id)
        expect(request.toolNames.every((name) => ctx.tools.get(name, agent) !== undefined)).toBe(true)
        for (const name of managedTools) {
          expect(request.toolNames.includes(name)).toBe(managed)
        }
      }

      const modelCalls = model.requests.length
      const compact = await ctx.commands.execute(old, '/compact', [], signal())
      expect(compact?.result.kind, compact?.result.text).toBe('success')
      expect(compact?.result.text).toContain('Compacted')
      expect(await old.session.readEvents()).toContainEqual(expect.objectContaining({ type: 'compaction/summary' }))
      expect(model.requests).toHaveLength(modelCalls)
    },
    { engine: ContaxisEngine, preset }
  )
})
