import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { measureCapacityBudget } from '../../../../src/dsh/capacity/capacity-budget'
import { createFirstResultPager, type FirstResultPaging } from '../../../../src/dsh/capacity/paging'
import { readToolReplacement } from '../../../../src/dsh/local/tool-replacement'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { registerReadPresets, withReadFixture } from '../../../support/read-fixture'

async function registerPaging(ctx: Context, results: FirstResultPaging[], requiredLine: () => string, protectAll = false) {
  await registerReadPresets(ctx)
  ctx.loader.builtins['fixture-result-paging'] = {
    inject: ['contaxisHost'],
    async apply(scope: Context) {
      const pageFirstResults = await createFirstResultPager(scope)
      scope.on('agent/pre-step', async (step, next) => {
        const decision = await next()
        if (decision.kind !== 'enter' || step.step !== 2) return decision
        const { agent, signal, turn } = step
        const budget = await measureCapacityBudget({ agent, signal, target: step.modelSelection, admitted: decision.messages })
        if (!budget) return decision
        const originals = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
        const required = originals.flatMap((event) => {
          if (event.type !== 'tool/result') return []
          const block = event.data.message.content[0]
          if (block?.type !== 'text') return []
          const index = block.text.indexOf(requiredLine())
          if (index === -1) return []
          const start = Array.from(block.text.slice(0, index)).length
          return [{ seq: event.seq, block: 0, start, end: start + Array.from(requiredLine()).length }]
        })
        results.push(
          await pageFirstResults({
            agent,
            signal,
            budget,
            turn,
            step: step.step,
            oldHistoryExhausted: true,
            canCommit: () => true,
            required,
            protectedSeqs: protectAll ? originals.map(({ seq }) => seq) : [],
          })
        )
        return decision
      })
    },
  }
  await ctx.agentPresets.register({
    id: 'fixture-paged',
    plugins: [
      {
        id: 'compaction',
        name: 'cordis:fixture-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [{ id: 'engine', name: 'cordis:fixture-compaction', config: { auto: false } }],
      },
      { id: 'contaxis', name: 'cordis:contaxis-preset', config: { localManagement: true } },
      { id: 'paging', name: 'cordis:fixture-result-paging' },
    ],
  })
}

const required = 'Documented unique 🧭 qualifier'
const failure = 'ERROR failing verification must remain'
function fileText(name: string) {
  return (
    Array.from({ length: 80 }, (_, index) => {
      if (index === 36) return required
      if (index === 61) return failure
      return `${name} row ${index + 1} ${'status remains idle '.repeat(8)}`
    }).join('\r\n') + '\r\n'
  )
}

it.each([1, 2])('projects the first %s built-in read results within the target window and verifies recoverable omissions', async (count) => {
  await withReadFixture(async ({ ctx, model, create, resume, workspace }) => {
    const plans: FirstResultPaging[] = []
    await registerPaging(ctx, plans, () => required)
    const paths = Array.from({ length: count }, (_, index) => `evidence-${index}.txt`)
    for (const path of paths) await writeFile(join(workspace, path), fileText(path))
    const limit = 1100
    model.setRoute('fixture', { contextWindow: limit, maxInputTokens: limit })
    const handle = await create(`first-paging-${count}`, 'fixture-paged')
    const { agent } = handle
    const tools = paths.map((file_path) => ({ name: 'read', arguments: { file_path } }))
    model.enqueue(agent, { outcome: 'tool', tools })
    await send(agent, 'Read the independent files and keep the qualifier.')
    expect(model.requests).toHaveLength(2)
    expect(model.requests[1].outcome, JSON.stringify(plans)).toBe('answer')
    expect(model.requests[1].estimatedInputTokens).toBeLessThanOrEqual(limit)
    expect(plans).toHaveLength(1)
    const [plan] = plans
    assert.ok(plan.kind === 'paged', JSON.stringify(plan))
    expect(plan.durable).toBe(true)
    expect(plan.savedTokens).toBeGreaterThan(0)
    expect(plan.results).toHaveLength(count)
    const log = await agent.session.readEvents()
    const ids = model.requests[0].messages
    expect(ids.some(({ role }) => role === 'tool')).toBe(false)
    for (const result of plan.results) {
      const original = log[result.originalSeq]
      const price = log[result.replacementSeq - 1]
      const page = log[result.replacementSeq]
      assert.ok(original.type === 'tool/result' && price.type === 'compaction/prune' && page.type === 'tool/result')
      expect(page.data.message.toolCallId).toBe(original.data.message.toolCallId)
      expect(model.requests[1].messages.filter(({ id }) => id === original.data.message.id)).toEqual([page.data.message])
      const shown = page.data.message.content[0]
      assert.ok(shown.type === 'text')
      expect(shown.text).toContain(required)
      expect(shown.text).toContain(failure)
      expect(shown.text).toContain('/contaxis recall')
      expect(read(ctx, agent.session).presented.get(page.seq)?.complete).toBe(false)
      expect(read(ctx, agent.session).presented.has(original.seq)).toBe(false)
      expect((await readToolReplacement(agent.session, page))?.retained).toEqual(result.retained)
      expect(result.omitted.length).toBeGreaterThan(0)
    }

    const first = plan.results[0]
    const gap = first.omitted[0]
    const original = log[first.originalSeq]
    assert.ok(original.type === 'tool/result' && original.data.message.content[0].type === 'text')
    const expected = Array.from(original.data.message.content[0].text)
      .slice(gap.start, gap.start + 12)
      .join('')
    await handle.dispose()
    const reopened = await resume(agent.id, 'fixture-paged')
    model.setRoute('fixture', { contextWindow: 8000, maxInputTokens: 8000 })
    const signal = new AbortController().signal
    const inspection = await ctx.commands.execute(reopened.agent, '/contaxis inspect', [], signal)
    expect(inspection?.result.text).toContain(`from original #${first.originalSeq}`)
    const beforeRecall = model.requests.length
    const recall = await ctx.commands.execute(reopened.agent, `/contaxis recall #${first.originalSeq} 0 [${gap.start},${gap.start + 12})`, [], signal)
    expect(recall?.result.kind).toBe('success')
    expect(model.requests).toHaveLength(beforeRecall)
    await send(reopened.agent, 'Use the recovered evidence')
    expect(model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)?.content).toContainEqual({ type: 'text', text: expected })
    const current = (await reopened.agent.session.readEvents()).filter((event) => event.type === 'tool/result').at(-1)
    assert.ok(current?.type === 'tool/result')
    expect((await readToolReplacement(reopened.agent.session, current))?.retained).toContainEqual({
      seq: first.originalSeq,
      block: 0,
      start: gap.start,
      end: gap.start + 12,
    })
  })
})

it('keeps an explicitly protected first result and emits no shadow price', async () => {
  await withReadFixture(async ({ ctx, model, create, workspace }) => {
    const plans: FirstResultPaging[] = []
    await registerPaging(ctx, plans, () => required, true)
    await writeFile(join(workspace, 'protected.txt'), fileText('protected'))
    model.setRoute('fixture', { contextWindow: 1100 })
    const { agent } = await create('first-paging-protected', 'fixture-paged')
    model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: 'protected.txt' } } })
    await send(agent, 'Keep this exact result')
    expect(plans).toEqual([{ kind: 'blocked', reason: 'protected' }])
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/prune')).toBe(false)
  })
})

it('preserves a failed sibling while paging a successful built-in read', async () => {
  await withReadFixture(async ({ ctx, model, create, workspace }) => {
    const plans: FirstResultPaging[] = []
    await registerPaging(ctx, plans, () => required)
    await writeFile(join(workspace, 'successful.txt'), fileText('successful'))
    model.setRoute('fixture', { contextWindow: 1100, maxInputTokens: 1100 })
    const { agent } = await create('first-paging-mixed', 'fixture-paged')
    model.enqueue(agent, {
      outcome: 'tool',
      tools: ['successful.txt', 'missing.txt'].map((file_path) => ({ name: 'read', arguments: { file_path } })),
    })
    await send(agent, 'Read both files')
    const [plan] = plans
    assert.ok(plan?.kind === 'paged', JSON.stringify(plans))
    expect(plan.results).toHaveLength(1)
    expect(model.requests[1].outcome).toBe('answer')
    const events = await agent.session.readEvents()
    const failed = events.find((event) => event.type === 'tool/result' && event.data.message.isError)
    assert.ok(failed?.type === 'tool/result')
    expect(model.requests[1].messages.find(({ id }) => id === failed.data.message.id)).toEqual(failed.data.message)
    expect(agent.session.surface.nodes).toContain(failed.seq)
  })
})
