import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import Engine from '../../../src/dsh/engine/engine'
import { hasPresentedPage, verifyPresentedPages } from '../../../src/dsh/capacity/page-coverage'
import * as preset from '../../../src/dsh/preset'
import { readToolReplacement, replaceToolResult } from '../../../src/dsh/local/tool-replacement'
import { historyToolName } from '../../../src/recovery/evidence'
import { readRecallEvent } from '../../../src/recovery/recall'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { assertExcerpt, lineSpan, ordinaryTurn, originalRead, pairedRead, query, record, recordFile, row, toolResults } from '../../support/recovery-fixture'

function capturePreset() {
  let scope: Context | undefined
  const get = () => {
    assert.ok(scope)
    return scope
  }
  return {
    get,
    modules: {
      engine: Engine,
      preset: {
        ...preset,
        async apply(ctx: Context, config: Parameters<typeof preset.apply>[1]) {
          scope = ctx
          await preset.apply(ctx, config)
        },
      },
    },
  }
}

it.each(['excerpt', 'recalled-excerpt'] as const)('re-establishes delivery of a verified %s after cold reopen', async (mode) => {
  const composition = capturePreset()
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, recordFile), record())
    const handle = await create('delivered-' + mode, capacityPresets.managed)
    const { agent } = handle
    const original = await originalRead(model, agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    const excerpted = await ordinaryTurn(model, agent, 'Continue reviewing the record.')
    assertExcerpt(excerpted.messages, original)
    if (mode === 'recalled-excerpt') await ordinaryTurn(model, agent, query(16))
    const prior = (await toolResults(agent)).at(-1)
    assert.ok(prior && prior.surfaceOp !== 'append')
    const id = agent.id
    await handle.dispose()

    const { agent: reopened } = await resume(id, capacityPresets.managed)
    const pending = read(ctx, reopened.session)
    expect(pending.presented.size).toBe(0)
    await verifyPresentedPages(composition.get(), reopened, pending, new Set())
    expect(hasPresentedPage(reopened, pending, prior.seq)).toBe(false)

    await ordinaryTurn(model, reopened, 'Re-establish delivery.')
    const delivered = read(ctx, reopened.session)
    const receipt = delivered.presented.get(prior.seq)
    expect(receipt).toMatchObject({ complete: false, original: [] })
    expect(delivered.presented.has(original.seq)).toBe(false)

    await verifyPresentedPages(composition.get(), reopened, delivered, new Set([original.seq]))
    expect(hasPresentedPage(reopened, delivered, prior.seq)).toBe(false)
    await verifyPresentedPages(composition.get(), reopened, delivered, new Set())
    expect(hasPresentedPage(reopened, delivered, prior.seq)).toBe(true)
    expect(read(ctx, reopened.session).presented.get(prior.seq)).toEqual(receipt)

    const officialRead = reopened.ctx.tools.get('read', reopened)
    assert.ok(officialRead)
    const shadow = await reopened.ctx.plugin({
      apply(scope: Context) {
        scope.tools.register({ ...officialRead, description: 'Unrelated fixture tool.' })
      },
    })
    try {
      expect(hasPresentedPage(reopened, delivered, prior.seq)).toBe(false)
    } finally {
      await shadow.dispose()
    }

    await writeFile(join(workspace, 'archive.txt'), 'Long archived trace of supplier arrivals and paper stock. '.repeat(120))
    const archive = await originalRead(model, reopened, 'archive.txt')
    await expect.poll(() => read(ctx, reopened.session).presented.get(archive.seq)?.complete).toBe(true)
    const compact = await ctx.commands.execute(reopened, '/contaxis compact', [], new AbortController().signal)
    expect(compact?.result.kind, compact?.result.text).toBe('success')
    expect(reopened.session.surface.nodes).not.toContain(prior.seq)
    const span = { seq: original.seq, block: 0, ...lineSpan(original, 25) }
    model.enqueue(reopened, { outcome: 'tool', tool: { name: historyToolName, arguments: span } })
    await send(reopened, 'Read the original row that the excerpt omitted.')
    expect(model.requests.at(-1)?.messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([{ type: 'text', text: row(25) }]),
      })
    )
  }, composition.modules)
})

it('requires each recall derivative to preserve the proven base and earlier supplements', async () => {
  const composition = capturePreset()
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, recordFile), record())
    const handle = await create('excerpt-dropped-supplement', capacityPresets.managed)
    const { agent } = handle
    const original = await originalRead(model, agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await ordinaryTurn(model, agent, 'Continue reviewing the record.')
    await ordinaryTurn(model, agent, query(16))
    await ordinaryTurn(model, agent, query(18))
    const current = (await toolResults(agent)).at(-1)
    assert.ok(current && current.surfaceOp !== 'append')
    const proof = await readToolReplacement(agent.session, current)
    assert.ok(proof)
    const content = current.data.message.content
    expect(content).toHaveLength(5)
    const id = agent.id
    await handle.dispose()
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    let rewritten: ReturnType<typeof replaceToolResult>
    const remove = ctx.on('agent/request', async ({ agent: subject }, next) => {
      const config = await next()
      const visible = subject === reopened && (await readRecallEvent(reopened.session, current.seq))
      if (visible && visible.type === 'tool/result')
        rewritten = replaceToolResult(reopened.session, ctx.tokenMeter, {
          current: visible,
          originalSeq: original.seq,
          expectedGeneration: reopened.session.surface.contentGeneration,
          retained: [...proof.retained.slice(0, -2), proof.retained.at(-1)!],
          content: [content[0], ...content.slice(-2)],
        })
      return config
    })
    const request = await ordinaryTurn(model, reopened, 'Deliver the replacement.')
    remove()
    assert.ok(rewritten)
    expect(await readToolReplacement(reopened.session, rewritten)).toBeDefined()
    expect(pairedRead(request.messages, original).content).toEqual(rewritten.data.message.content)
    const delivered = read(ctx, reopened.session)
    expect(delivered.presented.get(rewritten.seq)).toMatchObject({ complete: false })
    await verifyPresentedPages(composition.get(), reopened, delivered, new Set())
    expect(hasPresentedPage(reopened, delivered, rewritten.seq)).toBe(false)
  }, composition.modules)
})

it('does not retire an excerpt whose exact text still omits mandatory failure evidence', async () => {
  const composition = capturePreset()
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, recordFile), record())
    const handle = await create('excerpt-invalid-failure-context', capacityPresets.managed)
    const { agent } = handle
    const original = await originalRead(model, agent)
    const block = original.data.message.content[0]
    assert.ok(block?.type === 'text')
    const points = Array.from(block.text)
    const left = lineSpan(original, 3).start
    const right = lineSpan(original, 63).start
    const id = agent.id
    await handle.dispose()
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    let replacement: ReturnType<typeof replaceToolResult>
    const remove = ctx.on('agent/request', async ({ agent: subject }, next) => {
      const config = await next()
      const visible = subject === reopened && (await readRecallEvent(reopened.session, original.seq))
      if (visible && visible.type === 'tool/result')
        replacement = replaceToolResult(reopened.session, ctx.tokenMeter, {
          current: visible,
          originalSeq: original.seq,
          expectedGeneration: reopened.session.surface.contentGeneration,
          retained: [
            { seq: original.seq, block: 0, start: 0, end: left },
            { seq: original.seq, block: 0, start: right, end: points.length },
          ],
          content: [
            {
              type: 'text',
              text: points.slice(0, left).join('') + '[Contaxis: omitted 60 lines (3-62) from event #' + original.seq + '.]\n' + points.slice(right).join(''),
            },
          ],
        })
      return config
    })
    await ordinaryTurn(model, reopened, 'Deliver the replacement.')
    remove()
    assert.ok(replacement)
    expect(await readToolReplacement(reopened.session, replacement)).toBeDefined()
    const delivered = read(ctx, reopened.session)
    expect(delivered.presented.get(replacement.seq)).toMatchObject({ complete: false })
    await verifyPresentedPages(composition.get(), reopened, delivered, new Set())
    expect(hasPresentedPage(reopened, delivered, replacement.seq)).toBe(false)
  }, composition.modules)
})

it('keeps a presented M3 derivative with only a partial recall of its page gaps', async () => {
  const composition = capturePreset()
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const paths = ['report-a.txt', 'report-b.txt']
    const text = Array.from({ length: 250 }, (_, index) => 'log entry ' + index + ' xxxxxxxxxxxxxxxx').join('\n') + '\n'
    for (const path of paths) await writeFile(join(workspace, path), text)
    model.setRoute('fixture', { contextWindow: 2700, maxInputTokens: 2700 })
    const { agent } = await create('partial-derivative-page', capacityPresets.managed)
    model.enqueue(agent, { outcome: 'tool', tools: paths.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, 'Read both reports.')
    expect(model.requests.at(-1)?.outcome).toBe('answer')
    const page = (await toolResults(agent)).find((event) => event.surfaceOp !== 'append')
    assert.ok(page)
    const source = await readToolReplacement(agent.session, page)
    assert.ok(source?.retained.length === 2 && source.retained[1].start - source.retained[0].end > 12)
    const start = source.retained[0].end
    model.setRoute('fixture', { contextWindow: 100_000 })
    const queued = await ctx.commands.execute(
      agent,
      '/contaxis recall #' + source.originalSeq + ' 0 [' + start + ',' + (start + 12) + ')',
      [],
      new AbortController().signal
    )
    expect(queued?.result.kind, queued?.result.text).toBe('success')
    await ordinaryTurn(model, agent, 'Deliver the small recovered range.')
    const derivative = (await toolResults(agent)).at(-1)
    assert.ok(derivative?.surfaceOp !== 'append' && derivative?.surfaceOp.startSeq === page.seq)
    const delivered = read(ctx, agent.session)
    expect(delivered.presented.get(derivative.seq)).toMatchObject({ complete: false })
    await verifyPresentedPages(composition.get(), agent, delivered, new Set())
    expect(hasPresentedPage(agent, delivered, derivative.seq)).toBe(false)
  }, composition.modules)
})
