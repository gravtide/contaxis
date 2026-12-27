import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { builtinCommandName, resolveCommand } from '@deepseek-ai/dsh-commands/builtin'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { CONTEXT_WINDOW_EXCEEDED_CODE, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../src/dsh/engine/engine'
import * as preset from '../../src/dsh/preset'
import { capacityPresets, traceCapacityRequests, withCapacityFixture } from '../support/capacity-fixture'
import { send } from '../support/dsh-fixture'

function runtimeSnapshots(messages: GenerateOptions['messages']) {
  return messages.filter((message) => String(message.source?.kind) === 'runtime-context')
}

it('refreshes runtime context after request admission and rebuilds it after official /compact', async () => {
  await withCapacityFixture(async ({ ctx, create, model, resume }) => {
    const handle = await create('runtime-refresh', capacityPresets.local, { maxTokens: 256 })
    const { agent } = handle
    const { session } = agent
    const engine = ctx.agentPresets.serviceFor(agent, 'compaction')
    assert.ok(engine instanceof BasicCompactionEngine)
    expect(engine.config.auto).toBe(false)
    expect(ctx.get('compaction')).toBeUndefined()
    expect(ctx.agentPresets.serviceFor(agent, 'toolResultPruner')).toBeUndefined()
    expect(ctx.commands.find(agent, 'compact')?.definitionId).toBe('@deepseek-ai/dsh-command-compact')

    const runtimeBefore = 'The context before the request hook'
    const runtimeAfter = 'The context offered at admission'
    let runtime = runtimeBefore
    ctx.systemPrompt.section({ name: 'capacity-contract-system', order: 1, text: 'Keep the ordinary system instruction.' })
    ctx.systemPrompt.context({ name: 'capacity-contract-context', order: 1, text: () => runtime, required: true })
    ctx.on('agent/request', ({ agent: owner, turn }, next) => {
      if (owner === agent && turn === 1) runtime = runtimeAfter
      return next()
    })
    const { trace } = traceCapacityRequests(ctx, agent)
    await send(agent, 'Old fixture history with verifiable facts. '.repeat(180))
    expect(trace.map(({ kind }) => kind)).toEqual(['pre-step', 'request', 'stream'])
    expect(trace.slice(0, 2)).toMatchObject([
      { turn: 1, step: 1, nodeSeqs: [] },
      { turn: 1, step: 1, nodeSeqs: [] },
    ])
    const first = model.requests[0]
    expect(first).toMatchObject({ maxTokens: 256, model: 'fixture' })
    expect(runtimeSnapshots(first.messages)).toHaveLength(1)
    expect(runtimeSnapshots(first.messages)[0].content).toEqual([expect.objectContaining({ text: expect.stringContaining(runtimeAfter) })])
    expect(JSON.stringify(first.messages)).not.toContain(runtimeBefore)
    const originalSnapshot = (await session.readEvents()).find((event) => event.type === 'user/message' && String(event.data.source.kind) === 'runtime-context')
    assert.ok(originalSnapshot?.type === 'user/message')
    assert.ok(trace[2].kind === 'stream')
    expect(trace[2].nodeSeqs).toContain(originalSnapshot.seq)
    const systemHead = session.surface.nodes[0]
    expect(first.messages[0]).toMatchObject({
      role: 'system',
      content: expect.arrayContaining([expect.objectContaining({ text: 'Keep the ordinary system instruction.' })]),
    })
    await send(agent, 'Confirm the old work')

    const command = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    assert.ok(command)
    expect(command.result.kind).toBe('success')
    const log = await session.readEvents()
    const opening = log.find((event) => event.type === 'compaction/start')
    const checkpoint = log.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(opening && checkpoint)
    expect(opening.data.sourceCommandId).toBe(command.commandId)
    expect(checkpoint.sourceEventSeqs).toContain(originalSnapshot.seq)
    expect(session.surface.nodes[0]).toBe(systemHead)
    expect(model.requests.filter(({ purpose }) => purpose === 'compaction')).toHaveLength(1)

    await send(agent, 'Continue after compaction')
    const rebuiltRequest = model.requests.at(-1)?.messages ?? []
    expect(rebuiltRequest[0]).toMatchObject({ role: 'system', content: first.messages[0].content, source: { kind: 'system-prompt', reset: true } })
    expect(rebuiltRequest[0].id).not.toBe(first.messages[0].id)
    const reset = (await session.readEvents()).find((event) => event.type === 'system/message' && event.data.message.id === rebuiltRequest[0].id)
    assert.ok(reset?.type === 'system/message')
    expect(reset.surfaceOp).toEqual({ op: 'replace', startSeq: systemHead, endSeq: systemHead })
    expect(session.surface.nodes[0]).toBe(reset.seq)
    const rebuilt = runtimeSnapshots(rebuiltRequest)
    expect(rebuilt).toHaveLength(1)
    expect(rebuilt[0].id).not.toBe(originalSnapshot.data.id)
    expect(rebuilt[0].content).toEqual([expect.objectContaining({ text: expect.stringContaining(runtimeAfter) })])
    const beforeClose = session.deriveMessages()
    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id, capacityPresets.local, { maxTokens: 256 })
    expect(reopened.agent.session.deriveMessages()).toEqual(beforeClose)
    await send(reopened.agent, 'Continue after reopening')
    expect(runtimeSnapshots(model.requests.at(-1)?.messages ?? []).map(({ id }) => id)).toEqual(rebuilt.map(({ id }) => id))
  })
})

it('pairs a parallel read group with a failed sibling before the continuation and after JSONL reopen', async () => {
  await withCapacityFixture(async ({ ctx, create, model, resume, workspace, trace: readTrace }) => {
    const handle = await create('parallel-reads', capacityPresets.native)
    const { agent } = handle
    const { session } = agent
    await writeFile(join(workspace, 'present.txt'), 'Original diagnostic line 🧭\r\n')
    const { trace } = traceCapacityRequests(ctx, agent)
    let resolveSibling: (completed: boolean) => void = () => {}
    const siblingComplete = new Promise<boolean>((resolve) => {
      resolveSibling = resolve
    })
    let overlapped = false
    ctx.on('tools/execute', async (execution, next) => {
      if (execution.agent !== agent) return next()
      if (execution.callId === 'present') overlapped = await Promise.race([siblingComplete, delay(1000, false, { ref: false })])
      try {
        return await next()
      } finally {
        if (execution.callId === 'missing') resolveSibling(true)
      }
    })
    model.enqueue(agent, {
      outcome: 'tool',
      tools: [
        { name: 'read', arguments: { file_path: 'present.txt' }, callId: 'present' },
        { name: 'read', arguments: { file_path: 'missing.txt' }, callId: 'missing' },
      ],
    })
    await send(agent, 'Read both records')
    expect(overlapped).toBe(true)
    expect(trace.map(({ kind }) => kind)).toEqual(['pre-step', 'request', 'stream', 'pre-step', 'request', 'stream'])
    expect(trace.slice(3, 5)).toMatchObject([
      { turn: 1, step: 2 },
      { turn: 1, step: 2 },
    ])
    expect(model.requests).toHaveLength(2)

    const log = await session.readEvents()
    const calls = log.filter((event) => event.type === 'tool/call')
    const results = log.filter((event) => event.type === 'tool/result')
    expect(calls.map(({ data }) => data.callId)).toEqual(['present', 'missing'])
    expect(results.map(({ data }) => [data.message.toolCallId, data.message.isError, data.error?.code])).toEqual([
      ['present', false, undefined],
      ['missing', true, 'FS_NOT_FOUND'],
    ])
    expect(results.map(({ sourceEventSeqs }) => sourceEventSeqs)).toEqual(calls.map(({ seq }) => [seq]))
    expect(
      readTrace
        .filter((item) => item.kind === 'observed')
        .map(({ observation }) => observation.kind)
        .sort()
    ).toEqual(['absent', 'present'])
    const providerMessages = model.requests[1].messages
    expect(providerMessages.filter(({ role }) => role === 'tool')).toEqual(results.map(({ data }) => data.message))
    const batch = providerMessages.find((message) => message.role === 'assistant' && message.content.some((block) => block.type === 'tool-call'))
    expect(batch?.content).toMatchObject([
      { type: 'tool-call', id: 'present' },
      { type: 'tool-call', id: 'missing' },
    ])
    const visible = session.deriveMessages()
    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id, capacityPresets.native)
    expect(reopened.agent.session.deriveMessages()).toEqual(visible)
    expect((await reopened.agent.session.readEvents()).slice(0, log.length)).toEqual(log)
  })
})

it('lets native compaction recover one actual threshold overflow without opening a second step', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('native-overflow', capacityPresets.native, { maxTokens: 256 })
    const { session } = agent
    const engine = ctx.agentPresets.serviceFor(agent, 'compaction')
    assert.ok(engine instanceof BasicCompactionEngine)
    expect(engine.config.auto).toBe(true)
    await send(agent, 'Older session facts for the budget contract. '.repeat(220))
    const limit = model.requests[0].estimatedInputTokens + 160
    model.setRoute('narrow', { contextWindow: 98_000, maxInputTokens: limit })
    agent.model.select({ provider: 'fixture', model: 'narrow' })

    const { trace } = traceCapacityRequests(ctx, agent)
    const input = 'Current work to retain during native retry. '.repeat(100)
    await send(agent, input)
    const main = model.requests.slice(1).filter(({ purpose }) => purpose === undefined)
    expect(main.map(({ model, outcome }) => [model, outcome])).toEqual([
      ['narrow', 'overflow'],
      ['narrow', 'answer'],
    ])
    expect(main[0].estimatedInputTokens).toBeGreaterThan(limit)
    expect(main[1].estimatedInputTokens).toBeLessThanOrEqual(limit)
    expect(main[0].maxTokens).toBe(256)
    expect(agent.session.requestContext()?.contextWindow).toBe(98_000)
    expect(trace.map(({ kind }) => kind)).toEqual(['pre-step', 'request', 'stream', 'request-error', 'request', 'stream'])
    expect(trace[3]).toMatchObject({ turn: 2, step: 1, code: CONTEXT_WINDOW_EXCEEDED_CODE })
    expect(trace[4]).toMatchObject({ turn: 2, step: 1 })

    const events = await session.readEvents()
    expect(events.filter(({ type }) => type === 'step/start').map(({ data }) => data)).toEqual([
      { turn: 1, step: 1 },
      { turn: 2, step: 1 },
    ])
    const failures = events.filter(({ type }) => type === 'assistant/attempt')
    expect(failures).toHaveLength(1)
    expect(failures[0].data).toMatchObject({ turn: 2, step: 1 })
    expect(events.filter(({ type }) => type === 'compaction/end')).toHaveLength(1)
    const inputs = events.filter((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === input))
    expect(inputs).toHaveLength(1)
    for (const request of main) expect(request.messages).toContainEqual(inputs[0].data)
  })
})

it('keeps an unrecoverable first overflow as a single failed attempt and resumes the session', async () => {
  await withCapacityFixture(async ({ ctx, create, model, resume }) => {
    const handle = await create('first-overflow', capacityPresets.native)
    const { agent } = handle
    const { session } = agent
    model.setRoute('fixture', { contextWindow: 100_000, maxInputTokens: 1 })
    const initial = 'An original input that must survive the first failure'
    await send(agent, initial)
    expect(model.requests.map(({ outcome }) => outcome)).toEqual(['overflow'])
    const log = await session.readEvents()
    expect(log.filter(({ type }) => type === 'assistant/attempt')).toHaveLength(1)
    expect(log.filter(({ type }) => type === 'compaction/start')).toEqual([])
    expect(log.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    await ctx.sessions.flush(session)
    await handle.dispose()

    model.setRoute('fixture', { contextWindow: 100_000 })
    const reopened = await resume(session.id, capacityPresets.native)
    await send(reopened.agent, 'Continue on the restored route')
    expect(model.requests.map(({ outcome }) => outcome)).toEqual(['overflow', 'answer'])
    const logAfter = await reopened.agent.session.readEvents()
    expect(logAfter.slice(0, log.length)).toEqual(log)
    const original = logAfter.filter(
      (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === initial)
    )
    expect(original).toHaveLength(1)
    expect(model.requests[1].messages).toContainEqual(original[0].data)
  })
})

it('keeps the builtin compact identity when the managed preset provides /compact', async () => {
  await withCapacityFixture(
    async ({ ctx, create }) => {
      const { agent } = await create('managed-compact-identity', capacityPresets.managed)
      const descriptors = ctx.commands.list(agent)
      const descriptor = descriptors.find(({ name }) => name === 'compact')
      assert.ok(descriptor)
      expect(descriptor.definitionId).toBe('@deepseek-ai/dsh-command-compact')
      expect(builtinCommandName(descriptor)).toBe('compact')
      expect(resolveCommand('压缩', descriptors)?.name).toBe('compact')
      expect(resolveCommand('compact', descriptors)?.name).toBe('compact')
      const usage = await ctx.commands.execute(agent, '/compact extra', [], new AbortController().signal)
      expect(usage?.result).toMatchObject({ kind: 'error', text: 'Contaxis: /compact does not take arguments.' })
    },
    { engine: ContaxisEngine, preset }
  )
})
