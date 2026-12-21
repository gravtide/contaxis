import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../src/dsh/engine'
import * as preset from '../../src/dsh/preset'
import { readToolReplacement } from '../../src/dsh/tool-replacement'
import { historyToolName } from '../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { read } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'

const modules = { engine: ContaxisEngine, preset }
const window = 2700
const paths = ['report-a.txt', 'report-b.txt']
const rows = Array.from({ length: 250 }, (_, index) => 'log entry ' + index + ' xxxxxxxxxxxxxxxx')

it('continues after a first page fills the request and reopens with exact historical recall', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    for (const path of paths) await writeFile(join(workspace, path), rows.join('\n') + '\n')
    const handle = await create('page-next-turn', capacityPresets.managed)
    const { agent } = handle
    model.enqueue(agent, { outcome: 'tool', tools: paths.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, 'Read both reports')
    expect(model.requests[1]?.outcome).toBe('answer')
    const events = await agent.session.readEvents()
    const pages = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp !== 'append')
    expect(pages).toHaveLength(2)
    for (const page of pages) {
      expect(read(ctx, agent.session).presented.get(page.seq)).toMatchObject({ complete: false })
    }
    const provenance = await readToolReplacement(agent.session, pages[0])
    assert.ok(provenance)
    const original = events[provenance.originalSeq]
    assert.ok(original.type === 'tool/result' && original.data.message.content[0].type === 'text')
    const points = Array.from(original.data.message.content[0].text)
    const [left, right] = provenance.retained
    assert.ok(left && right && right.start - left.end > 24)
    const span = { seq: provenance.originalSeq, block: 0, start: left.end, end: left.end + 24 }
    const exact = points.slice(span.start, span.end).join('')

    await send(agent, 'Continue with the report now.')
    expect(model.requests).toHaveLength(3)
    expect(model.requests[2]).toMatchObject({ outcome: 'answer' })
    expect(model.requests[2].estimatedInputTokens).toBeLessThanOrEqual(window)
    const after = await agent.session.readEvents()
    const checkpoint = after.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    expect(pages.every(({ seq }) => !agent.session.surface.nodes.some((node) => node === seq))).toBe(true)

    const id = agent.id
    await handle.dispose()
    for (const path of paths) await writeFile(join(workspace, path), 'Disk content changed')
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    expect(read(ctx, reopened.session).presented.size).toBe(0)
    model.enqueue(reopened, { outcome: 'tool', tool: { name: historyToolName, arguments: span } })
    await send(reopened, 'Read the omitted historical range')
    expect(model.requests).toHaveLength(5)
    const recalled = model.requests[4]
    expect(recalled.outcome).toBe('answer')
    expect(recalled.messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([{ type: 'text', text: exact }]),
      })
    )
  }, modules)
})

it.each(['failed-continuation', 'cold-reopen', 'explicit-retention'] as const)(
  'keeps the group when the page lacks delivery or is protected (%s)',
  async (scenario) => {
    await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
      model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
      for (const path of paths) await writeFile(join(workspace, path), rows.join('\n') + '\n')
      const handle = await create('page-no-receipt-' + scenario, capacityPresets.managed)
      const { agent } = handle
      model.enqueue(agent, { outcome: 'tool', tools: paths.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
      if (scenario === 'failed-continuation') model.enqueue(agent, { outcome: 'overflow' })
      await send(agent, 'Read both reports')
      const pages = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
      expect(pages).toHaveLength(2)
      expect(model.requests).toHaveLength(2)
      expect(model.requests[1].outcome).toBe(scenario === 'failed-continuation' ? 'overflow' : 'answer')

      let subject = agent
      if (scenario === 'cold-reopen') {
        const id = agent.id
        await handle.dispose()
        subject = (await resume(id, capacityPresets.managed)).agent
      }
      if (scenario !== 'explicit-retention') {
        expect(pages.every(({ seq }) => !read(ctx, subject.session).presented.has(seq))).toBe(true)
      }
      await send(subject, scenario === 'explicit-retention' ? 'Keep both full read results verbatim.' : 'Continue with the report now.')
      expect(model.requests).toHaveLength(3)
      const events = await subject.session.readEvents()
      expect(events.some(({ type }) => type === 'compaction/summary')).toBe(false)
      for (const { seq } of pages) expect(subject.session.surface.nodes.some((node) => node === seq)).toBe(true)
      if (scenario === 'cold-reopen') {
        model.setRoute('fixture', { contextWindow: 6000, maxInputTokens: 6000 })
        await send(subject, 'Re-establish delivery on a larger window.')
        expect(model.requests[3]?.outcome).toBe('answer')
        expect(pages.every(({ seq }) => read(ctx, subject.session).presented.has(seq))).toBe(true)

        model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
        await send(subject, 'Continue after the confirmed delivery.')
        expect(model.requests[4]?.outcome).toBe('answer')
        expect((await subject.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(true)
      }
    }, modules)
  }
)

it('keeps delivered pages when a third-party tool owns the history name', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const conflicting = defineTool({
      name: historyToolName,
      description: 'Unrelated tool with the historical recall name.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      async execute() {
        return 'This tool has no access to Contaxis history.'
      },
    })
    ctx.tools.register(conflicting)
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    for (const path of paths) await writeFile(join(workspace, path), rows.join('\n') + '\n')
    const { agent } = await create('page-conflicting-history-tool', capacityPresets.managed)
    expect(agent.ctx.tools.get(historyToolName, agent)).toBe(conflicting)
    model.enqueue(agent, { outcome: 'tool', tools: paths.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, 'Read both reports')
    expect(model.requests[1]?.outcome).toBe('answer')
    const pages = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
    expect(pages).toHaveLength(2)
    for (const { seq } of pages) expect(read(ctx, agent.session).presented.get(seq)).toMatchObject({ complete: false })

    await send(agent, 'Continue with the report now.')
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
    for (const { seq } of pages) expect(agent.session.surface.nodes).toContain(seq)
  }, modules)
})
