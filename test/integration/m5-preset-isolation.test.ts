import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../src/dsh/engine'
import * as preset from '../../src/dsh/preset'
import { historyToolName } from '../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { read, readCommands } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../support/read-fixture'

const reviewTool = 'contaxis_request_compaction'
const managedTools = [reviewTool, historyToolName] as const
const commandHints = {
  [capacityPresets.native]: 'status | inspect',
  [capacityPresets.local]: 'status | inspect | recall #event block [start,end)',
  [capacityPresets.managed]: 'status | inspect | recall #event block [start,end) | compact',
} as const
const signal = () => new AbortController().signal

it('keeps native, local-only and fully managed live sessions isolated in one host', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const native = (await create('isolation-native', capacityPresets.native)).agent
      const local = (await create('isolation-local', capacityPresets.local)).agent
      const managed = (await create('isolation-managed', capacityPresets.managed)).agent
      const sessions: [Agent, keyof typeof commandHints][] = [
        [native, capacityPresets.native],
        [local, capacityPresets.local],
        [managed, capacityPresets.managed],
      ]

      for (const [agent, presetId] of sessions) {
        const catalog = ctx.commands.list(agent)
        expect(catalog.find(({ name }) => name === 'contaxis')).toMatchObject({
          name: 'contaxis',
          input: { hint: commandHints[presetId] },
        })
        expect(catalog.some(({ name }) => name === 'compact')).toBe(true)
        expect(ctx.commands.find(agent, 'contaxis')?.recordInput).toBe(false)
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

      const unsupported = await ctx.commands.execute(native, '/contaxis recall #1 0 [0,1)', [], signal())
      expect(unsupported?.result).toMatchObject({ kind: 'error', text: 'Use /contaxis status or /contaxis inspect.' })
      const localCompact = await ctx.commands.execute(local, '/contaxis compact', [], signal())
      expect(localCompact?.result).toMatchObject({
        kind: 'error',
        text: 'Use /contaxis status, /contaxis inspect, or /contaxis recall #18 0 [6,15).',
      })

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
      const compact = await ctx.commands.execute(managed, '/contaxis compact', [], signal())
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
