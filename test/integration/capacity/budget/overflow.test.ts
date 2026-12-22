import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, traceCapacityRequests, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const file = 'review.txt'
const input = 'Continue the review under these additional constraints. '.repeat(44)

it.each(['fit', 'overflow-again', 'flush-error'] as const)('recovers a real provider overflow with at most one retry for %s', async (mode) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
    const { agent } = await create('managed-overflow', capacityPresets.managed)
    const { session } = agent
    await readFileThroughAgent(model, agent, { file_path: file }, 'Review the earlier report')
    const original = (await session.readEvents()).find(({ type }) => type === 'tool/result')!
    await expect.poll(() => read(ctx, session).presented.get(original.seq)?.complete).toBe(true)
    const limit = mode === 'overflow-again' ? 1 : model.requests[1].estimatedInputTokens + 80
    model.setRoute('fixture', { contextWindow: 100_000, maxInputTokens: limit })
    const { trace } = traceCapacityRequests(ctx, agent)
    let adopted = false
    const eventStop = ctx.on('session/event', (owner, event) => {
      if (owner === session && event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint') adopted = true
    })
    const flushStop = ctx.on('session/flush', (owner) => {
      if (adopted && owner === session && mode === 'flush-error') throw new Error('Fixture save failed after compaction')
    })
    try {
      await send(agent, input)
    } finally {
      flushStop()
      eventStop()
    }

    const attempted = model.requests.slice(2)
    expect(attempted.map(({ outcome }) => outcome)).toEqual(
      mode === 'fit' ? ['overflow', 'answer'] : mode === 'overflow-again' ? ['overflow', 'overflow'] : ['overflow']
    )
    expect(attempted.every(({ purpose }) => purpose === undefined)).toBe(true)
    if (attempted.length > 1) expect(attempted[1].estimatedInputTokens).toBeLessThan(attempted[0].estimatedInputTokens)
    const events = await session.readEvents()
    expect(events.filter(({ type }) => type === 'compaction/summary')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'step/start' && event.data.turn === 2)).toHaveLength(1)
    const natural = events.filter(
      (event) =>
        event.type === 'user/message' && event.data.source.kind === 'user' && event.data.content.some((block) => block.type === 'text' && block.text === input)
    )
    expect(natural).toHaveLength(1)
    for (const request of attempted) expect(request.messages).toContainEqual(natural[0].data)
    expect(trace.filter((item) => item.kind === 'request-error')).toEqual(
      Array.from({ length: mode === 'overflow-again' ? 2 : 1 }, () => expect.objectContaining({ code: CONTEXT_WINDOW_EXCEEDED_CODE, turn: 2, step: 1 }))
    )
    expect(agent.inbox.nextTurn).toEqual([])
  }, modules)
})

it('does not retry an oversized first request without older material', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('no-overflow-progress', capacityPresets.managed)
    const nextHandler: string[] = []
    ctx.on('agent/request-error', ({ failure }, next) => {
      nextHandler.push(failure.code)
      return next()
    })
    model.setRoute('fixture', { contextWindow: 100_000, maxInputTokens: 1 })
    await send(agent, input)
    expect(model.requests.map(({ outcome }) => outcome)).toEqual(['overflow'])
    expect(nextHandler).toEqual([CONTEXT_WINDOW_EXCEEDED_CODE])
    const events = await agent.session.readEvents()
    expect(events.filter(({ type }) => type === 'compaction/start')).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: CONTEXT_WINDOW_EXCEEDED_CODE } } } })
  }, modules)
})

it('delegates other provider errors unchanged, and suppresses recovery after cancellation', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
    const { agent } = await create('overflow-delegation', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const observed: string[] = []
    ctx.on('agent/request-error', ({ failure }, next) => {
      observed.push(failure.code)
      return next()
    })
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        throw new LlmError('Fixture route failed', 'HTTP_502')
      },
    })
    await send(agent, 'This failure goes to the existing error handlers.')
    model.enqueue(agent, {
      outcome: 'overflow',
      async beforeReply() {
        agent.cancel({ kind: 'user' })
      },
    })
    await send(agent, 'Cancel before the terminal overflow is handled.')
    expect(observed).toEqual(['HTTP_502'])
    const events = await agent.session.readEvents()
    expect(events.filter(({ type }) => type === 'compaction/summary')).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    expect(model.requests).toHaveLength(4)
  }, modules)
})

it('uses a closed and presented tool boundary only under hard pressure within the same turn', async () => {
  await withCapacityFixture(async ({ create, model, workspace }) => {
    const { agent } = await create('hard-tool-boundary', capacityPresets.managed)
    await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
    await writeFile(join(workspace, 'new.txt'), readFixtureLines.slice(0, 30).join('\n') + '\n')
    const firstCall = { name: 'read', arguments: { file_path: file }, callId: 'first-read' }
    const secondCall = { name: 'read', arguments: { file_path: 'new.txt' }, callId: 'second-read' }
    model.enqueue(
      agent,
      { outcome: 'tool', tool: firstCall },
      {
        outcome: 'tool',
        tool: secondCall,
        async beforeReply() {
          const measured = model.requests[1].estimatedInputTokens
          model.setRoute('fixture', { contextWindow: measured - 250, maxInputTokens: measured - 250 })
        },
      }
    )
    const prompt = 'Review these two reports independently.'
    await send(agent, prompt)
    const events = await agent.session.readEvents()
    const first = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === firstCall.callId)
    const second = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === secondCall.callId)
    const original = events.find((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === prompt))
    const summary = events.find((event) => event.type === 'compaction/summary')
    if (first?.type !== 'tool/result' || second?.type !== 'tool/result' || original?.type !== 'user/message' || summary?.type !== 'compaction/summary') {
      throw new Error('The hard-pressure replay did not adopt a tool-group summary')
    }
    expect(summary.data.shadowedSeqs).toContain(first.seq)
    expect(summary.data.shadowedSeqs).not.toContain(second.seq)
    expect(summary.data.shadowedSeqs).not.toContain(original.seq)
    expect(model.requests.map(({ outcome }) => outcome)).toEqual(['tool', 'tool', 'answer'])
    expect(model.requests.at(-1)?.messages).toContainEqual(second.data.message)
    expect(model.requests.at(-1)?.messages).toContainEqual(original.data)
  }, modules)
})
