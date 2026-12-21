import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../src/dsh/engine'
import * as preset from '../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { read } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'
import { readFileThroughAgent } from '../support/read-fixture'

it('shows at most three committed memory ranges and preserves confirmed use across inspections', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const file = 'checks.txt'
      const marker = 'Archived result 🧭 not for display'
      const rows = Array.from({ length: 64 }, (_, index) => (index === 15 ? marker : 'Check ' + (index + 1) + ' remains idle.'))
      await writeFile(join(workspace, file), rows.join('\n'))
      const { agent } = await create('inspect-memory', capacityPresets.managed)
      const input = [16, 24, 32, 40].map((line) => 'Keep line ' + line + ' of the first read of checks.txt verbatim for later comparison.').join('\n')
      await readFileThroughAgent(model, agent, { file_path: file }, input)
      await send(agent, 'I used line 16 of the first read of checks.txt for the comparison.')
      const events = await agent.session.readEvents()
      const original = events.find((event) => event.type === 'tool/result')
      const use = events.find(
        (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text.startsWith('I used'))
      )
      const directive = events.find(
        (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === input)
      )
      assert.ok(original && use && directive)
      const requests = model.requests.length
      const before = structuredClone(read(ctx, agent.session))
      const messages = agent.session.deriveMessages()
      const inspect = () => ctx.commands.execute(agent, '/contaxis inspect', [], new AbortController().signal)
      const first = await inspect()
      const second = await inspect()
      assert.ok(first?.result.kind === 'success' && second?.result.kind === 'success')
      assert.ok(typeof first.result.text === 'string' && typeof second.result.text === 'string')
      const formatting = (text: string) => text.split('\n').filter((line) => line.startsWith('Memory #'))
      const lines = formatting(first.result.text)
      expect(lines).toHaveLength(3)
      expect(lines.every((line) => line.startsWith('Memory #' + original.seq + ' block 0 ['))).toBe(true)
      expect(lines.every((line) => line.includes('keep verbatim (retention #' + directive.seq + ')'))).toBe(true)
      expect(lines.filter((line) => line.includes('used at #'))).toEqual([expect.stringContaining('used at #' + use.seq + '.')])
      expect(second.result.text).toBe(first.result.text)
      expect(first.result.text).not.toContain(marker)
      expect(read(ctx, agent.session)).toEqual(before)
      expect(agent.session.deriveMessages()).toEqual(messages)
      expect(model.requests).toHaveLength(requests)
      const inspectionEvents = (await agent.session.readEvents()).slice(events.length)
      expect(inspectionEvents.map(({ type }) => type)).toEqual(['command/run', 'command/done', 'command/run', 'command/done'])

      const { agent: unmanaged } = await create('inspect-unmanaged', capacityPresets.native)
      const other = await ctx.commands.execute(unmanaged, '/contaxis inspect', [], new AbortController().signal)
      expect(other?.result.kind).toBe('success')
      expect(other?.result.text).not.toContain('Memory #')
    },
    { engine: ContaxisEngine, preset }
  )
})
