import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { createRecallHandler } from '../../../src/dsh/recall/recall'
import { readToolReplacement, replaceToolResult } from '../../../src/dsh/local/tool-replacement'
import { readRecallOriginal, recallSourceKind } from '../../../src/recovery/recall'
import { loadContaxis, managedDefinition, read, readCommands } from '../../support/contaxis-fixture'
import { FixtureCompaction, registerReadTool, send, withDshFixture } from '../../support/dsh-fixture'

const text = (value: string) => ({ type: 'text' as const, text: value })
const signal = () => new AbortController().signal
const history = 'abc\r\n𠮷/contaxis recall rest of original output '.repeat(10)
const slice = (start: number, end: number) => Array.from(history).slice(start, end).join('')

async function setup(ctx: Context, canManage = (_agent: Agent) => true, toolText = history) {
  await loadContaxis(ctx)
  const handlers = new WeakMap<Agent, ReturnType<typeof createRecallHandler>>()
  ctx.loader.builtins['fixture-recall'] = {
    inject: ['commands', 'contaxisHost'],
    apply(scope: Context) {
      const handler = createRecallHandler(scope, canManage)
      scope.commands.register({
        name: 'fixture-recall',
        description: 'Test the Contaxis recall command adapter.',
        recordInput: false,
        handler(invocation) {
          handlers.set(invocation.agent, handler)
          return handler(invocation)
        },
      })
    },
  }
  ctx.loader.builtins['fixture-compaction'] = FixtureCompaction
  await ctx.agentPresets.register({
    ...managedDefinition,
    plugins: [
      ...managedDefinition.plugins,
      { id: 'recall', name: 'cordis:fixture-recall' },
      { id: 'compaction', name: 'cordis:fixture-compaction', isolate: { compaction: true } },
    ],
  })
  registerReadTool(ctx, toolText)
  return {
    protects: (agent: Agent) => handlers.get(agent)?.protects(agent),
    async recall(agent: Agent, seq: number, start: number, end: number) {
      const command = await ctx.commands.execute(agent, `/fixture-recall recall #${seq} 0 [${start},${end})`, [], signal())
      assert.ok(command)
      return command.result
    },
  }
}

async function originalResult(agent: Agent) {
  const original = (await agent.session.readEvents()).find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
  assert.ok(original?.type === 'tool/result')
  return original
}

it('holds already-visible evidence through a tool-call continuation and releases the protection at turn end', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    const { recall, protects } = await setup(ctx)
    const { agent } = await create('recall-entire-turn')
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read A')
    const original = await originalResult(agent)
    await expect(recall(agent, original.seq, 3, 12)).resolves.toMatchObject({ kind: 'success', text: expect.stringContaining('Already visible') })
    const during: [number, boolean | undefined][] = []
    ctx.on('agent/pre-step', ({ agent: subject, turn, step }, next) => {
      if (subject === agent && turn === 2) during.push([step, protects(agent)])
      return next()
    })
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read B and compare with A')
    expect(during).toEqual([
      [1, true],
      [2, true],
    ])
    const originalIds = (await agent.session.readEvents()).flatMap((event) => (event.type === 'tool/result' ? [event.data.message.id] : []))
    expect(originalIds).toHaveLength(2)
    const ids = model.requests
      .at(-1)
      ?.messages.filter(({ role }) => role === 'tool')
      .map(({ id }) => id)
    expect(ids).toEqual(originalIds)
    expect(protects(agent)).toBe(false)
    expect(model.requests).toHaveLength(4)
  })
})

it('skips reading visible original bodies, protects them for the normal step, and retains partial coverage through JSONL reopen', async () => {
  await withDshFixture(async ({ ctx, create, resume, model }) => {
    const { recall, protects } = await setup(ctx)
    const handle = await create('recall-overlap')
    const { agent } = handle
    const { session } = agent
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read evidence')
    const original = await originalResult(agent)
    const reads = vi.spyOn(session, 'readEvents')
    const before = model.requests.length
    await expect(recall(agent, original.seq, 3, 12)).resolves.toMatchObject({ kind: 'success', text: expect.stringContaining('Already visible') })
    expect(reads.mock.calls.some(([start]) => Number(start) === original.seq)).toBe(false)
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(model.requests).toHaveLength(before)
    expect(protects(agent)).toBe(true)
    reads.mockRestore()
    let protectedAtSend: boolean | undefined
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        protectedAtSend = protects(agent)
      },
    })
    await send(agent, 'Use visible evidence')
    expect(protectedAtSend).toBe(true)
    expect(protects(agent)).toBe(false)

    let replaceError: unknown
    ctx.on('agent/pre-step', (input, next) => {
      if (input.agent === agent && input.turn === 3 && input.step === 1) {
        try {
          assert.ok(
            replaceToolResult(session, ctx.tokenMeter, {
              current: original,
              content: [text(slice(3, 6))],
              expectedGeneration: session.surface.contentGeneration,
              originalSeq: original.seq,
              retained: [{ seq: original.seq, block: 0, start: 3, end: 6 }],
            })
          )
        } catch (error) {
          replaceError = error
        }
      }
      return next()
    })
    await send(agent, 'Keep a partial result')
    expect(replaceError).toBeUndefined()
    const requests = model.requests.length
    const [first, duplicate] = await Promise.all([recall(agent, original.seq, 3, 12), recall(agent, original.seq, 3, 12)])
    expect(first).toMatchObject({ kind: 'success', text: `Queued recall for #${original.seq} block 0 [6,12).` })
    expect(duplicate).toMatchObject({ kind: 'success', text: expect.stringContaining('Pending recall') })
    expect(agent.inbox.nextStep).toHaveLength(1)
    expect(agent.inbox.nextStep[0]).toMatchObject({ content: [], source: { kind: recallSourceKind } })
    expect(protects(agent)).toBe(true)
    expect(model.requests).toHaveLength(requests)

    await send(agent, 'Use queued evidence')
    const received = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    expect(received).toMatchObject({ role: 'tool', toolCallId: original.data.message.toolCallId })
    expect(received?.content).toContainEqual(text(slice(6, 12)))
    expect(received?.content).toContainEqual(text(slice(3, 6)))
    expect(model.requests.at(-1)?.messages.some(({ source }) => source?.kind === recallSourceKind)).toBe(false)
    const visible = read(ctx, session)
    const recalledSeq = visible.snapshot.visible.find(({ messageId }) => messageId === original.data.message.id)?.seq
    assert.ok(recalledSeq)
    expect(visible.presented.has(recalledSeq)).toBe(true)
    const coveredReads = vi.spyOn(session, 'readEvents')
    await expect(recall(agent, original.seq, 3, 12)).resolves.toMatchObject({ text: expect.stringContaining('Presentation was confirmed') })
    expect(coveredReads.mock.calls.some(([start]) => Number(start) === original.seq)).toBe(false)
    coveredReads.mockRestore()
    expect(model.requests).toHaveLength(requests + 1)

    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id)
    const restored = reopened.agent.session
    const recalled = (await restored.readEvents()).find((event) => event.type === 'tool/result' && event.seq === recalledSeq)
    assert.ok(recalled?.type === 'tool/result')
    expect((await readToolReplacement(restored, recalled))?.retained.map(({ start, end }) => [start, end])).toEqual([
      [3, 6],
      [6, 12],
    ])
    const restoredReads = vi.spyOn(restored, 'readEvents')
    await expect(recall(reopened.agent, original.seq, 3, 12)).resolves.toMatchObject({ text: expect.stringContaining('Presentation is unconfirmed') })
    expect(restoredReads.mock.calls.some(([start]) => Number(start) === original.seq)).toBe(false)
    restoredReads.mockRestore()
    const readEvents = restored.readEvents.bind(restored)
    const missingOriginal = vi.spyOn(restored, 'readEvents').mockImplementation(async (start, end) => {
      return Number(start) === original.seq ? [] : readEvents(start, end)
    })
    await expect(recall(reopened.agent, original.seq, 3, 15)).resolves.toMatchObject({
      kind: 'error',
      text: expect.stringContaining(`Unavailable #${original.seq} block 0 [12,15).`),
    })
    missingOriginal.mockRestore()
    await expect(recall(reopened.agent, original.seq, 3, 15)).resolves.toMatchObject({ text: `Queued recall for #${original.seq} block 0 [12,15).` })
    await send(reopened.agent, 'Use a wider excerpt')
    const wider = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    expect(wider?.content).toContainEqual(text(slice(12, 15)))
    expect(wider?.content.filter((block) => block.type === 'text' && block.text === slice(6, 12))).toHaveLength(1)
  })
})

it('supersedes an orphaned shadow price when the original result still occupies the verified position', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    const { recall } = await setup(ctx)
    const { agent } = await create('recall-half-written')
    const { session } = agent
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read before interruption')
    const original = await originalResult(agent)
    const price = ctx.tokenMeter.estimateMessage(original.data.message)
    let landed: Awaited<ReturnType<typeof replaceToolResult>>
    ctx.on('agent/pre-step', ({ agent: subject, turn }, next) => {
      if (subject === agent && turn === 2) {
        session.append('compaction/prune', {
          shadowedRange: { start: original.seq, end: original.seq },
          shadowedSeqs: [original.seq],
          shadowedTokenCount: price,
        })
        assert.ok(session.surface.nodes.includes(original.seq))
        landed = replaceToolResult(session, ctx.tokenMeter, {
          current: original,
          content: [text('Historical duplicate')],
          expectedGeneration: session.surface.contentGeneration,
          originalSeq: original.seq,
          retained: [],
        })
      }
      return next()
    })
    await send(agent, 'Recover the replacement')
    assert.ok(landed)
    expect((await session.readEvents()).filter((event) => event.type === 'compaction/prune')).toHaveLength(2)
    expect(landed.data.meta).toEqual(original.data.meta)
    expect(await readToolReplacement(session, landed)).toEqual({ originalSeq: original.seq, retained: [] })
    expect(
      replaceToolResult(session, ctx.tokenMeter, {
        current: original,
        content: [text('Stale replacement')],
        expectedGeneration: session.surface.contentGeneration,
        originalSeq: original.seq,
        retained: [],
      })
    ).toBeUndefined()
    await expect(recall(agent, original.seq, 3, 8)).resolves.toMatchObject({ text: expect.stringContaining('Queued recall') })
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        agent.cancel({ kind: 'user' })
      },
    })
    await send(agent, 'Cancel before the adapter returns')
    await expect(recall(agent, original.seq, 3, 8)).resolves.toMatchObject({ text: expect.stringContaining('Presentation is unconfirmed') })
    await send(agent, 'Deliver on a regular request')
    await expect(recall(agent, original.seq, 3, 8)).resolves.toMatchObject({ text: expect.stringContaining('Presentation was confirmed') })
  })
})

it('commits overlapping queued ranges as one contiguous excerpt without duplicating delivered text', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    const line = 'A𠮷BC😺D-中!'
    const { recall } = await setup(ctx, undefined, 'x'.repeat(4649) + '\r\n' + line + '\r\n')
    const { agent } = await create('recall-queued-overlap')
    const { session } = agent
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read the original line')
    const original = await originalResult(agent)
    const placeholder = text('Historical duplicate')
    const stop = ctx.on('agent/pre-step', ({ agent: subject }, next) => {
      if (subject === agent) {
        replaceToolResult(session, ctx.tokenMeter, {
          current: original,
          content: [placeholder],
          expectedGeneration: session.surface.contentGeneration,
          originalSeq: original.seq,
          retained: [],
        })
      }
      return next()
    })
    await send(agent, 'Keep a reference to the original line')
    stop()

    await expect(recall(agent, original.seq, 4654, 4656)).resolves.toMatchObject({ text: expect.stringContaining('Queued recall') })
    await expect(recall(agent, original.seq, 4651, 4660)).resolves.toMatchObject({ text: expect.stringContaining('Queued recall') })
    await expect(recall(agent, original.seq, 4652, 4660)).resolves.toMatchObject({ text: expect.stringContaining('Pending recall') })
    expect(agent.inbox.nextStep).toHaveLength(3)
    const boundary = session.seq
    const calls = model.requests.length
    await send(agent, 'Use the complete line')

    const edits = (await session.readEvents(boundary)).filter((event) => event.type === 'compaction/prune' || event.type === 'tool/result')
    expect(edits.map(({ type }) => type)).toEqual(['compaction/prune', 'tool/result'])
    const replacement = edits[1]
    assert.ok(replacement?.type === 'tool/result')
    const source = await readToolReplacement(session, replacement)
    expect(source?.retained).toEqual([{ seq: original.seq, block: 0, start: 4651, end: 4660 }])
    const received = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    expect(received).toMatchObject({
      role: 'tool',
      content: [placeholder, text(expect.stringContaining(`#${original.seq} block 0 [4651,4660)`)), text(line)],
    })
    expect(model.requests).toHaveLength(calls + 1)

    await expect(recall(agent, original.seq, 4652, 4660)).resolves.toMatchObject({ text: expect.stringContaining('Presentation was confirmed') })
    expect(agent.inbox.nextStep).toHaveLength(0)
    await send(agent, 'Continue with the delivered line')
    const latest = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    expect(latest?.content).toEqual(received?.content)
    expect((await session.readEvents(boundary)).filter((event) => event.type === 'compaction/prune' || event.type === 'tool/result')).toEqual(edits)
  })
})

it.each(['after idle', 'already queued', 'queued turn rejected'] as const)('handles recall from a closing stream with the next turn %s', async (nextTurn) => {
  await withDshFixture(async ({ ctx, create, model }) => {
    const { recall } = await setup(ctx)
    const { agent } = await create('recall-at-stream-end')
    const { session } = agent
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read the original')
    const original = await originalResult(agent)
    const placeholder = text('Historical duplicate')
    const stop = ctx.on('agent/pre-step', ({ agent: subject }, next) => {
      if (subject === agent) {
        replaceToolResult(session, ctx.tokenMeter, {
          current: original,
          content: [placeholder],
          expectedGeneration: session.surface.contentGeneration,
          originalSeq: original.seq,
          retained: [],
        })
      }
      return next()
    })
    await send(agent, 'Keep a reference')
    stop()

    const stopRejecting = ctx.on(
      'agent/pre-step',
      ({ agent: subject, turn }, next) => {
        return subject === agent && turn === 4 && nextTurn === 'queued turn rejected' ? Promise.resolve({ kind: 'reject' }) : next()
      },
      { prepend: true }
    )
    let acknowledgement: Awaited<ReturnType<typeof recall>> | undefined
    let pendingDuringStream: number | undefined
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        acknowledgement = await recall(agent, original.seq, 3, 12)
        pendingDuringStream = agent.inbox.nextStep.length
        if (nextTurn !== 'after idle') {
          agent.followup(createUserMessage({ content: [text('Use the queued evidence')], source: { kind: 'user' } }))
        }
      },
    })
    const calls = model.requests.length
    await send(agent, 'Produce an ordinary reply')
    stopRejecting()
    expect(acknowledgement).toMatchObject({ text: expect.stringContaining('Queued recall') })
    expect(pendingDuringStream).toBe(1)

    const first = model.requests[calls].messages.find(({ id }) => id === original.data.message.id)
    expect(first?.content).toEqual([placeholder])
    if (nextTurn === 'queued turn rejected') {
      expect(model.requests).toHaveLength(calls + 1)
      expect(agent.inbox.nextStep).toHaveLength(0)
      expect((await session.readEvents()).some((event) => event.type === 'turn/end' && event.data.turn === 4 && event.data.reason.kind === 'blocked')).toBe(
        true
      )
      await send(agent, 'Proceed after rejection')
      expect(model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)?.content).toEqual([placeholder])
      expect((await session.readEvents()).filter((event) => event.type === 'compaction/prune')).toHaveLength(1)
      return
    }
    if (nextTurn === 'after idle') {
      expect(model.requests).toHaveLength(calls + 1)
      expect(agent.inbox.nextStep).toHaveLength(1)
      await readCommands(ctx, agent)
      expect(agent.inbox.nextStep).toHaveLength(1)
      await send(agent, 'Use the queued evidence')
    }
    expect(model.requests).toHaveLength(calls + 2)
    const second = model.requests[calls + 1].messages.find(({ id }) => id === original.data.message.id)
    expect(second?.role).toBe('tool')
    expect(second?.content).toContainEqual(text(slice(3, 12)))
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect((await session.readEvents()).filter((event) => event.type === 'compaction/prune')).toHaveLength(2)
  })
})

it('lets cancelled, rejected and revoked requests retry without delivering raw tool text as a command', async () => {
  await withDshFixture(async ({ ctx, create, resume, model }) => {
    let authorized = true
    const { recall, protects } = await setup(ctx, () => authorized)
    const handle = await create('recall-cancel')
    const { agent } = handle
    const { session } = agent
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'Read the fixture')
    const original = await originalResult(agent)
    const user = (await session.readEvents()).find((event) => event.type === 'user/message' && event.data.source.kind === 'user')
    assert.ok(user)
    await expect(recall(agent, user.seq, 0, 2)).resolves.toMatchObject({ kind: 'error' })
    ctx.on('agent/pre-step', (input, next) => {
      if (input.agent === agent && input.turn === 2 && input.step === 1) {
        replaceToolResult(session, ctx.tokenMeter, {
          current: original,
          content: [text('Historical duplicate')],
          expectedGeneration: session.surface.contentGeneration,
          originalSeq: original.seq,
          retained: [],
        })
      }
      return next()
    })
    await send(agent, 'Prune the fixture')
    const replacement = (await session.readEvents()).find((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
    assert.ok(replacement)
    await expect(recall(agent, replacement.seq, 0, 2)).resolves.toMatchObject({ kind: 'error' })
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        await recall(agent, original.seq, 6, 23)
      },
    })
    await send(agent, 'Finish the reply before explicit cancellation')
    expect(agent.inbox.nextStep).toHaveLength(1)
    agent.cancel({ kind: 'user' })
    expect(protects(agent)).toBe(false)
    await expect(recall(agent, original.seq, 6, 23)).resolves.toMatchObject({ text: expect.stringContaining('Queued recall') })
    const stop = ctx.on('agent/pre-step', async () => ({ kind: 'reject' }), { prepend: true })
    const before = model.requests.length
    await send(agent, 'Reject this step')
    stop()
    expect(model.requests).toHaveLength(before)
    expect(protects(agent)).toBe(false)
    await expect(recall(agent, original.seq, 6, 23)).resolves.toMatchObject({ text: expect.stringContaining('Queued recall') })
    authorized = false
    expect(protects(agent)).toBe(false)
    await send(agent, 'Run under revoked authorization')
    expect(model.requests.at(-1)?.messages.flatMap(({ content }) => content)).not.toContainEqual(text(slice(6, 23)))
    authorized = true
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        await recall(agent, original.seq, 6, 23)
      },
    })
    await send(agent, 'Finish the reply before reopening')
    expect(agent.inbox.nextStep).toHaveLength(1)
    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id)
    expect(reopened.agent.inbox.nextStep).toHaveLength(0)
    await expect(recall(reopened.agent, original.seq, 6, 23)).resolves.toMatchObject({ text: expect.stringContaining('Queued recall') })
    await send(reopened.agent, 'Run with authorization restored')
    expect(model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)?.content).toContainEqual(text(slice(6, 23)))
    expect(
      (await reopened.agent.session.readEvents()).filter((event) => event.type === 'user/message' && event.data.source.kind === recallSourceKind)
    ).toHaveLength(0)
  })
})

it('verifies the old log after real compaction and reports a gap when the paired tool result leaves the view', async () => {
  await withDshFixture(async ({ ctx, create, model, resume }) => {
    const { recall } = await setup(ctx)
    await ctx.plugin(ToolResultPruner, { thresholdChars: 100, headChars: 1, tailChars: 0 })
    const handle = await create('recall-compacted')
    const { agent } = handle
    model.enqueue(agent, { outcome: 'tool' })
    await send(agent, 'First turn with material worth compacting. '.repeat(30))
    const original = await originalResult(agent)
    ctx.on('agent/pre-step', (input, next) => {
      if (input.agent === agent && input.turn === 2 && input.step === 1) ctx.toolResultPruner.pruneSession(agent.session)
      return next()
    })
    await send(agent, 'Second turn after old evidence')
    await expect(recall(agent, original.seq, 3, 15)).resolves.toMatchObject({
      kind: 'error',
      text: expect.stringContaining('does not have a verified pruning history'),
    })
    await send(agent, 'Third turn after old evidence')
    const { session } = agent
    const compaction = ctx.agentPresets.serviceFor(agent, 'compaction')
    assert.ok(compaction)
    const calls = model.requests.length
    expect(await compaction.compactNow(agent, signal())).not.toBeNull()
    expect(session.surface.nodes).not.toContain(original.seq)
    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id)
    const restored = reopened.agent.session
    const reference = {
      session: read(ctx, restored).snapshot.key,
      span: { seq: original.seq, block: 0, start: 3, end: 15 },
    }
    const recovered = await readRecallOriginal(restored, reference)
    assert.ok(recovered)
    await expect(recovered.read(reference.span)).resolves.toBe(slice(3, 15))
    await expect(
      readRecallOriginal(restored, { ...reference, session: { ...reference.session, createdAt: reference.session.createdAt + 1 } })
    ).resolves.toBeUndefined()
    await expect(recall(reopened.agent, original.seq, 3, 15)).resolves.toMatchObject({
      kind: 'error',
      text: expect.stringContaining(`Unavailable #${original.seq} block 0 [3,15).`),
    })
    expect(reopened.agent.inbox.nextStep).toHaveLength(0)
    expect(model.requests).toHaveLength(calls)
    reopened.agent.followup(createUserMessage({ content: [text('Proceed without the old result')], source: { kind: 'user' } }))
    await reopened.agent.whenIdle()
    expect(model.requests.at(-1)?.messages.some(({ id }) => id === original.data.message.id)).toBe(false)
  })
})
