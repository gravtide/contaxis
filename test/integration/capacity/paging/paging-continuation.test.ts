import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { readToolReplacement } from '../../../../src/dsh/local/tool-replacement'
import { historyToolName } from '../../../../src/recovery/evidence'
import { sessionKeyFromHeader } from '../../../../src/session/session-log'
import { subtractSourceSpans } from '../../../../src/session/sources'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'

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
      const manual = await ctx.commands.execute(subject, '/compact', [], new AbortController().signal)
      expect(manual?.result.kind).toBe('error')
      expect((await subject.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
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
    expect((await ctx.commands.execute(agent, '/compact', [], new AbortController().signal))?.result.kind).toBe('error')
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
    for (const { seq } of pages) expect(agent.session.surface.nodes).toContain(seq)
  }, modules)
})

it.each(['direct-page', 'complete-recall'] as const)('allows the official manual command after verified %s delivery', async (mode) => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    for (const path of paths) await writeFile(join(workspace, path), rows.join('\n') + '\n')
    const handle = await create('manual-page-' + mode, capacityPresets.managed)
    const { agent } = handle
    model.enqueue(agent, { outcome: 'tool', tools: paths.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, 'Read both reports')
    expect(model.requests[1]?.outcome).toBe('answer')
    const events = await agent.session.readEvents()
    const originals = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp === 'append')
    const pages = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp !== 'append')
    expect(pages).toHaveLength(2)
    const signal = new AbortController().signal
    let subject = agent
    if (mode === 'complete-recall') {
      const id = agent.id
      await handle.dispose()
      // A larger window permits the deliberate full recall and another ordinary turn.
      model.setRoute('fixture', { contextWindow: 10000, maxInputTokens: 10000 })
      subject = (await resume(id, capacityPresets.managed)).agent
      expect(read(ctx, subject.session).presented.size).toBe(0)
      const requests: { locator: string; id: string; seq: number; end: number }[] = []
      for (const original of originals) {
        const block = original.data.message.content[0]
        assert.ok(block.type === 'text')
        const end = Array.from(block.text).length
        const locator = '#' + original.seq + ' 0 [0,' + end + ')'
        expect((await ctx.commands.execute(subject, '/contaxis recall ' + locator, [], signal))?.result.kind).toBe('success')
        requests.push({ locator, id: original.data.message.id, seq: original.seq, end })
      }
      await send(subject, 'Review both full logs before you finish, please.')
      expect(model.requests[2]?.outcome).toBe('answer')
      const restored = (await subject.session.readEvents()).filter((event) => event.type === 'tool/result').slice(-originals.length)
      expect(restored).toHaveLength(originals.length)
      const key = sessionKeyFromHeader(subject.session.header, subject.session.inheritedEventCount)
      for (const { locator, id, seq, end } of requests) {
        const event = restored.find((entry) => entry.data.message.id === id)
        assert.ok(event)
        const proof = await readToolReplacement(subject.session, event)
        assert.ok(proof)
        expect(
          subtractSourceSpans(
            { session: key, span: { seq, block: 0, start: 0, end } },
            proof.retained.map((span) => ({ session: key, span }))
          )
        ).toEqual([])
        expect(read(ctx, subject.session).presented.get(event.seq)).toMatchObject({ complete: false })
        const tool = model.requests[2].messages.find((message) => message.role === 'tool' && message.id === id)
        expect(tool?.content.length).toBeGreaterThan(1)
        const command = await ctx.commands.execute(subject, '/contaxis recall ' + locator, [], signal)
        expect(command?.result.text).toContain('Already visible')
      }
      await send(subject, 'The review is done. Continue with the next schedule.')
      expect(model.requests[3]?.outcome).toBe('answer')
    }

    const command = await ctx.commands.execute(subject, '/compact', [], signal)
    expect(command?.result, JSON.stringify(command?.result)).toMatchObject({ kind: 'success' })
    const summary = (await subject.session.readEvents()).find((event) => event.type === 'compaction/summary')
    assert.ok(summary)
    if (mode === 'direct-page') expect(summary.data.shadowedSeqs).toEqual(expect.arrayContaining(pages.map(({ seq }) => seq)))
    expect(subject.session.deriveMessages().filter(({ role }) => role === 'tool')).toHaveLength(0)
  }, modules)
})
