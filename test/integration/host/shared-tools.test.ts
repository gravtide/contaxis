import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { historyToolName } from '../../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send, type DshFixture } from '../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../support/read-fixture'

type HistorySpan = { seq: number; block: number; start: number; end: number }

function mountExecutionHostView(ctx: Context) {
  let root: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
  const wrapped = new WeakMap<ToolDefinition, ToolDefinition>()
  // DSH's execution-host registry keeps independent entries intact and offers stable copies of other entries.
  function offer(tool: ToolDefinition): ToolDefinition {
    if (tool.host === 'independent' || tool.host === 'explicit') return tool
    const previous = wrapped.get(tool)
    if (previous) return previous
    const copy = { ...tool, origin: tool, resolveHost: () => undefined }
    wrapped.set(tool, copy)
    return copy
  }
  ctx.tools.setHosts({
    register() {
      throw new Error('The execution-host view has no registrations of its own')
    },
    include(registry) {
      root = registry
      return () => {
        root = undefined
      }
    },
    get(name, scope) {
      const entry = root?.get(name, scope)
      return entry && offer(entry)
    },
    getAll(scope) {
      return root?.getAll(scope).map(offer) ?? []
    },
  })
}

async function recall(model: DshFixture['model'], agent: Agent, callId: string, span: HistorySpan) {
  const start = model.requests.length
  model.enqueue(agent, { outcome: 'tool', tool: { name: historyToolName, callId, arguments: span } })
  await send(agent, 'Retrieve the supplied historical range.')
  const request = model.requests
    .slice(start)
    .filter(({ sessionId }) => sessionId === agent.session.id)
    .at(-1)
  const result = request?.messages.find((message) => message.role === 'tool' && message.toolCallId === callId)
  assert.ok(result?.role === 'tool')
  return result
}

it.each(['native', 'execution host'] as const)('recovers checkpoint evidence for both live Agents with the %s registry', async (registry) => {
  await withCapacityFixture(
    async ({ ctx, create, resume, model, workspace }) => {
      if (registry === 'execution host') mountExecutionHostView(ctx)
      const first = await create('shared-history-first', capacityPresets.managed)
      const second = await create('shared-history-second', capacityPresets.managed)
      const { agent: unmanaged } = await create('shared-history-unmanaged', capacityPresets.native)
      const execute = (agent: Agent, line: string) => ctx.commands.execute(agent, line, [], new AbortController().signal)
      await send(second.agent, 'Start a separate review.')

      async function seed(agent: Agent, path: string, marker: string) {
        const text = readFixtureLines.map((line, index) => (index === 14 ? marker : line)).join('\n') + '\n'
        await writeFile(join(workspace, path), text)
        await readFileThroughAgent(model, agent, { file_path: path })
        const source = (await agent.session.readEvents()).find((event) => event.type === 'tool/result')
        assert.ok(source?.type === 'tool/result')
        await expect.poll(() => read(ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
        const block = source.data.message.content[0]
        assert.ok(block?.type === 'text')
        const offset = block.text.indexOf(marker)
        assert.ok(offset >= 0)
        const start = Array.from(block.text.slice(0, offset)).length
        const middle = start + 12
        const end = start + Array.from(marker).length
        expect((await execute(agent, '/compact'))?.result.kind).toBe('success')
        expect(agent.session.surface.nodes).not.toContain(source.seq)
        await writeFile(join(workspace, path), 'Updated disk contents.')
        return {
          first: { seq: source.seq, block: 0, start, end: middle },
          rest: { seq: source.seq, block: 0, start: middle, end },
          firstText: Array.from(marker).slice(0, 12).join(''),
          restText: Array.from(marker).slice(12).join(''),
        }
      }

      const firstRecord = await seed(first.agent, 'shared-first.txt', 'First agent 🧭 cedar checkpoint')
      const secondRecord = await seed(second.agent, 'shared-other.txt', 'Other agent 🧭 iris checkpoint')
      expect(firstRecord.first.seq).not.toBe(secondRecord.first.seq)
      expect(ctx.tools.get(historyToolName, unmanaged)).toBeUndefined()
      const [firstResult, secondResult] = await Promise.all([
        recall(model, first.agent, 'same-call-in-each-session', firstRecord.first),
        recall(model, second.agent, 'same-call-in-each-session', secondRecord.first),
      ])
      expect(firstResult).toMatchObject({ isError: false, content: expect.arrayContaining([{ type: 'text', text: firstRecord.firstText }]) })
      expect(secondResult).toMatchObject({ isError: false, content: expect.arrayContaining([{ type: 'text', text: secondRecord.firstText }]) })
      expect((await execute(second.agent, '/contaxis inspect'))?.result.text).toContain(historyToolName + '(')

      const foreign = await recall(model, first.agent, 'foreign-checkpoint', secondRecord.rest)
      expect(foreign.isError).toBe(true)
      expect(foreign.content).not.toContainEqual({ type: 'text', text: secondRecord.restText })
      const absent = await recall(model, unmanaged, 'unmanaged-checkpoint', firstRecord.first)
      expect(absent.isError).toBe(true)
      expect(absent.content).not.toContainEqual({ type: 'text', text: firstRecord.firstText })

      await first.dispose()
      const afterDispose = await recall(model, second.agent, 'after-peer-disposed', secondRecord.rest)
      expect(afterDispose).toMatchObject({ isError: false, content: expect.arrayContaining([{ type: 'text', text: secondRecord.restText }]) })

      const reopened = await resume(first.agent.session.id, capacityPresets.managed)
      const afterResume = await recall(model, reopened.agent, 'after-resume', firstRecord.rest)
      expect(afterResume).toMatchObject({ isError: false, content: expect.arrayContaining([{ type: 'text', text: firstRecord.restText }]) })
    },
    { engine: ContaxisEngine, preset }
  )
})
