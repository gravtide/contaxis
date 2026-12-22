import assert from 'node:assert/strict'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { PRUNE_MARKER, ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { expect, it } from 'vitest'
import { readSessionSourceSpan } from '../../../src/session/session-log'
import { loadContaxis, managedDefinition, read, readCommands } from '../../support/contaxis-fixture'
import { emptyPreset, FixtureCompaction, managedPreset, registerReadTool, send, withDshFixture } from '../../support/dsh-fixture'

it('observes one managed request per step across two retained revisions and an empty preset', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    await loadContaxis(ctx)
    ctx.loader.builtins['fixture-compaction'] = FixtureCompaction
    const definition: PresetDefinition = {
      ...managedDefinition,
      plugins: [...managedDefinition.plugins, { id: 'compaction', name: 'cordis:fixture-compaction', isolate: { compaction: true } }],
    }
    const unregister = await ctx.agentPresets.register(definition)
    await ctx.agentPresets.register({ id: emptyPreset, plugins: [] })
    const old = (await create('old-revision')).agent
    await unregister()
    await ctx.agentPresets.register(definition)
    const current = (await create('current-revision')).agent
    const unmanaged = (await create('unmanaged', emptyPreset)).agent
    expect(ctx.agentPresets.inspectCompositions().filter(({ id }) => id === managedPreset)).toHaveLength(2)

    const history = 'Historical fixture content '.repeat(500)
    const retriedInput = 'Retry this input once'
    await send(old, history)
    expect(read(ctx, old.session)).toMatchObject({ requests: 1, attempts: 1, returned: 1 })
    await expect.poll(() => [...read(ctx, old.session).presented.values()].some(({ original }) => original.length > 0)).toBe(true)
    const firstRead = await readCommands(ctx, old)
    expect(model.requests).toHaveLength(1)

    let retryBeforeSettlement: { returned: number; presented: boolean } | undefined
    model.enqueue(
      old,
      { outcome: 'overflow' },
      {
        outcome: 'answer',
        async beforeReply() {
          const beforeSettlement = read(ctx, old.session)
          const precedingInput = (await old.session.readEvents()).find(
            (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === retriedInput)
          )
          assert.ok(precedingInput)
          retryBeforeSettlement = { returned: beforeSettlement.returned, presented: beforeSettlement.presented.has(precedingInput.seq) }
        },
      }
    )
    await Promise.all([send(old, retriedInput), send(current, 'Current revision input'), send(unmanaged, 'Unmanaged input')])
    expect(retryBeforeSettlement).toEqual({ returned: 1, presented: false })

    const log = await old.session.readEvents()
    const inputEvents = log.filter(
      (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === retriedInput)
    )
    expect(inputEvents).toHaveLength(1)
    const settlements = log.filter((event) => event.type === 'assistant/attempt' || event.type === 'assistant/message')
    expect(settlements.map(({ type, data: { turn, step } }) => [type, turn, step])).toEqual([
      ['assistant/message', 1, 1],
      ['assistant/attempt', 2, 1],
      ['assistant/message', 2, 1],
    ])
    expect(log.filter((event) => event.type === 'step/start').map(({ data }) => data)).toEqual([
      { turn: 1, step: 1 },
      { turn: 2, step: 1 },
    ])
    const oldRequests = model.requests.filter(({ sessionId }) => sessionId === old.session.id)
    expect(oldRequests.map(({ outcome }) => outcome)).toEqual(['answer', 'overflow', 'answer'])
    for (const { messages } of oldRequests.slice(1)) {
      const content = messages.flatMap(({ content }) => content.flatMap((block) => (block.type === 'text' ? [block.text] : [])))
      expect(content).toContain(retriedInput)
      expect(content).not.toContain(firstRead.status)
      expect(content).not.toContain(firstRead.inspect)
    }

    await expect
      .poll(() => read(ctx, old.session).presented.get(inputEvents[0].seq)?.original)
      .toEqual([
        expect.objectContaining({ span: { seq: inputEvents[0].seq, block: 0, start: 0, end: retriedInput.length }, key: { turn: 2, step: 1, attempt: 2 } }),
      ])
    expect(read(ctx, old.session)).toMatchObject({ requests: 2, attempts: 3, returned: 2, failed: 1 })
    expect(read(ctx, current.session)).toMatchObject({ requests: 1, attempts: 1, returned: 1 })
    const currentView = read(ctx, current.session)
    const currentInput = currentView.snapshot.visible.find(({ role }) => role === 'user')
    assert.ok(currentInput)
    await expect.poll(() => read(ctx, current.session).presented.get(currentInput.seq)?.complete).toBe(true)
    const unmanagedView = read(ctx, unmanaged.session)
    expect(unmanagedView).toMatchObject({ requests: 0, attempts: 0, returned: 0 })
    expect(unmanagedView.presented.size).toBe(0)
    expect(ctx.commands.find(unmanaged, 'contaxis')).toBeUndefined()
    expect(await ctx.commands.execute(unmanaged, '/contaxis status', [], new AbortController().signal)).toBeUndefined()

    expect(model.requests).toHaveLength(5)
    await readCommands(ctx, old)
    await readCommands(ctx, current)
    expect(model.requests).toHaveLength(5)
  })
})

it('keeps same-ID tool replacement evidence distinct and restores the visible order from JSONL', async () => {
  await withDshFixture(async ({ ctx, create, model, resume }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    await ctx.plugin(ToolResultPruner, { thresholdChars: 80, headChars: 1, tailChars: 0 })
    const retained = '🧭'
    const omitted = 'Hidden fixture record'
    const originalText = retained + (omitted + '. ').repeat(10)
    const prunedText = retained + PRUNE_MARKER
    registerReadTool(ctx, originalText)

    const first = await create('tool-reopen')
    const { agent } = first
    const { session } = agent
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read the record')
    const firstTurn = await session.readEvents()
    const toolRows = firstTurn.filter((event) => event.type === 'tool/result')
    expect(toolRows).toHaveLength(1)
    const [original] = toolRows
    expect(original.surfaceOp).toBe('append')
    const call = firstTurn.find((event) => event.type === 'tool/call')
    assert.ok(call)
    expect(original.sourceEventSeqs).toEqual([call.seq])
    const originalSpan = { seq: original.seq, block: 0, start: 0, end: Array.from(originalText).length }
    await expect
      .poll(() => read(ctx, session).presented.get(original.seq))
      .toMatchObject({
        key: { turn: 1, step: 2, attempt: 1 },
        original: [expect.objectContaining({ span: originalSpan })],
        complete: true,
      })
    expect(model.requests[1].messages).toContainEqual(
      expect.objectContaining({ id: original.data.message.id, content: [{ type: 'text', text: originalText }] })
    )

    ctx.on('agent/pre-step', (input, next) => {
      // JSONL requires a tool replacement to be logged inside an open turn.
      if (input.agent === agent && input.turn === 2 && input.step === 1) ctx.toolResultPruner.pruneSession(session)
      return next()
    })
    let nodesDuringReplacement: readonly number[] | undefined
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        nodesDuringReplacement = [...read(ctx, session).presented.keys()]
      },
    })
    await send(agent, 'Continue from the pruned record')

    const log = await session.readEvents()
    const replacements = log.filter((event) => event.type === 'tool/result' && event.surfaceOp !== 'append' && event.surfaceOp.op === 'replace')
    expect(replacements).toHaveLength(1)
    const [replacement] = replacements
    assert.ok(replacement.type === 'tool/result')
    expect(replacement.data.message.id).toBe(original.data.message.id)
    expect(replacement.data.message.content).toEqual([{ type: 'text', text: prunedText }])
    expect(replacement.sourceEventSeqs).toEqual([original.seq])
    expect(model.requests[2].messages).toContainEqual(expect.objectContaining({ id: original.data.message.id, content: [{ type: 'text', text: prunedText }] }))
    expect(nodesDuringReplacement).toContain(original.seq)
    expect(nodesDuringReplacement).not.toContain(replacement.seq)

    const before = read(ctx, session)
    const replacementSpan = { seq: replacement.seq, block: 0, start: 0, end: Array.from(prunedText).length }
    expect(before.presented.get(replacement.seq)).toMatchObject({
      key: { turn: 2, step: 1, attempt: 1 },
      original: [],
      complete: false,
    })
    expect(before.presented.get(original.seq)?.original.map(({ span }) => span)).toEqual([originalSpan])
    expect(before.snapshot.replacements).toBe(1)
    expect(before.snapshot.uncertain).toBe(false)
    expect(before.snapshot.visible.map(({ seq }) => seq)).toEqual(session.surface.nodes)
    expect(before.snapshot.visible.some(({ seq }) => seq === original.seq)).toBe(false)
    expect(before.snapshot.visible.find(({ seq }) => seq === replacement.seq)).toMatchObject({
      role: 'tool',
      messageId: original.data.message.id,
      sources: [original.seq],
      replaced: [original.seq],
    })
    const latestInput = before.snapshot.visible.filter(({ role }) => role === 'user').at(-1)
    assert.ok(latestInput)
    await expect.poll(() => read(ctx, session).presented.get(latestInput.seq)?.complete).toBe(true)
    const { inspect } = await readCommands(ctx, agent)
    expect(inspect).toContain('#' + replacement.seq + ' tool')
    expect(inspect).not.toContain(omitted)
    expect(model.requests).toHaveLength(3)

    const visible = session.deriveMessages()
    await ctx.sessions.flush(session)
    await first.dispose()
    const reopened = await resume(session.id)
    const restored = reopened.agent.session
    expect(restored).not.toBe(session)
    expect(restored.deriveMessages()).toEqual(visible)
    expect((await restored.readEvents()).slice(0, log.length)).toEqual(log)
    const restoredView = read(ctx, restored)
    expect(restoredView).toMatchObject({ snapshot: before.snapshot, requests: 0, attempts: 0, returned: 0 })
    expect(restoredView.presented.size).toBe(0)
    const key = restoredView.snapshot.key
    await expect(readSessionSourceSpan(restored, { session: key, span: originalSpan })).resolves.toBe(originalText)
    await expect(readSessionSourceSpan(restored, { session: key, span: replacementSpan })).resolves.toBe(prunedText)
    await expect(readSessionSourceSpan(restored, { session: { ...key, createdAt: key.createdAt + 1 }, span: originalSpan })).resolves.toBeUndefined()
    const reopenedRead = await readCommands(ctx, reopened.agent)
    expect(reopenedRead.inspect).toContain('#' + replacement.seq + ' tool')
    expect(reopenedRead.inspect).toContain('presentation unknown')
    expect(model.requests).toHaveLength(3)

    await send(reopened.agent, 'Continue after reopening')
    const continued = read(ctx, restored)
    expect(continued).toMatchObject({ requests: 1, attempts: 1, returned: 1 })
    expect(continued.presented.has(original.seq)).toBe(false)
    expect(continued.presented.get(replacement.seq)?.key).toEqual({ turn: 3, step: 1, attempt: 1 })
    expect(model.requests).toHaveLength(4)
  })
})

it('confirms only the pruned version when the original tool result was never sent', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    await ctx.plugin(ToolResultPruner, { thresholdChars: 80, headChars: 1, tailChars: 0 })
    const retained = '🧭'
    const originalText = retained + ' Omitted fixture evidence.'.repeat(10)
    const prunedText = retained + PRUNE_MARKER
    registerReadTool(ctx, originalText)
    const { agent } = await create('prune-before-send')
    const { session } = agent

    ctx.on('agent/pre-step', (input, next) => {
      if (input.agent === agent && input.step === 2) ctx.toolResultPruner.pruneSession(session)
      return next()
    })
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read and prune before continuing')
    const rows = (await session.readEvents()).filter((event) => event.type === 'tool/result')
    expect(rows).toHaveLength(2)
    const [original, replacement] = rows
    expect(replacement.data.message.id).toBe(original.data.message.id)
    expect(replacement.sourceEventSeqs).toEqual([original.seq])
    expect(model.requests).toHaveLength(2)
    expect(model.requests[1].messages.filter((message) => 'id' in message && message.id === original.data.message.id)).toEqual([
      expect.objectContaining({ content: [{ type: 'text', text: prunedText }] }),
    ])
    const { presented } = read(ctx, session)
    expect(presented.has(original.seq)).toBe(false)
    expect(presented.get(replacement.seq)).toMatchObject({
      key: { turn: 1, step: 2, attempt: 1 },
      original: [],
      complete: false,
    })
  })
})
