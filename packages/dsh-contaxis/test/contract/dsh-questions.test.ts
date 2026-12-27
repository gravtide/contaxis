import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { isTimedAskUserQuestionSchema } from '@deepseek-ai/dsh-user-questions'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { questionServiceFor } from '../../src/dsh/questions/question-service'
import { capacityPresets } from '../support/capacity-fixture'
import { send } from '../support/dsh-fixture'
import { mountQuestionStorage, questionTool, withQuestionFixture } from '../support/question-fixture'

const items = [
  { id: 'delivery', question: 'Choose a delivery format.', options: [{ label: 'Plain text', description: 'For archived reports only.' }, { label: 'PDF' }] },
  { id: 'checks', question: 'Choose verification targets.', multi_select: true, options: [{ label: 'Windows' }, { label: 'Linux' }] },
]
const batch = {
  answers: [
    { id: 'checks', selected: ['Windows', 'Linux'], custom: 'Also verify 🧭' },
    { id: 'delivery', selected: [] },
  ],
}

it.each([
  { mode: 'legacy', placement: 'root' },
  { mode: 'legacy', placement: 'preset' },
  { mode: 'timed', placement: 'root' },
  { mode: 'timed', placement: 'preset' },
] as const)('runs the official $mode question in the $placement tool scope', async ({ mode, placement }) => {
  await withQuestionFixture(
    async ({ ctx, model, create, questions }) => {
      const { agent } = await create('question-scope', capacityPresets.managed)
      const { agent: local } = await create('question-control', capacityPresets.local)
      expect(questionServiceFor(agent.session)?.owner(agent.session)?.agent).toBe(agent)
      expect(questionServiceFor(local.session)?.owner(local.session)).toBeUndefined()
      const official = ctx.tools.get(questionTool, agent)
      expect(official).toBeDefined()
      expect(ctx.tools.get(questionTool, local)).toBe(placement === 'root' ? official : undefined)
      expect(ctx.tools.get(questionTool)).toBe(placement === 'root' ? official : undefined)

      const callId = await questions.ask(agent, items, batch)
      const events = await agent.session.readEvents()
      const call = events.find((event) => event.type === 'tool/call' && event.data.callId === callId)
      const result = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === callId)
      assert.ok(call?.type === 'tool/call' && result?.type === 'tool/result')
      expect(call.data.name).toBe(questionTool)
      expect(JSON.parse(call.data.arguments)).toEqual({ questions: items })
      expect(result.sourceEventSeqs).toEqual([call.seq])
      expect(result.data.message.isError).toBe(false)
      expect(result.data.message.content).toEqual([{ type: 'text', text: JSON.stringify(batch) }])
      const schema = agent.session.requestHeader()?.tools?.find(({ name }) => name === questionTool)
      assert.ok(schema)
      expect(isTimedAskUserQuestionSchema(schema)).toBe(mode === 'timed')
      expect(questions.state(agent)).toEqual({ active: [], settled: mode === 'timed' ? [{ callId, answers: batch.answers }] : [] })
      expect(model.requests).toHaveLength(2)
      expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
      expect(model.requests[1].messages).toContainEqual(result.data.message)
    },
    { mode, placement }
  )
})

it('supports a cancelled client, real timeout, re-opened wait and a verified late answer', async () => {
  await withQuestionFixture(async ({ create, resume, model, questions }) => {
    const handle = await create('question-continuations', capacityPresets.managed)
    const { agent } = handle
    const cancelled = await questions.ask(agent, items, 'cancel')
    const failed = (await agent.session.readEvents()).find((event) => event.type === 'tool/result' && event.data.message.toolCallId === cancelled)
    assert.ok(failed?.type === 'tool/result')
    expect(failed.data.message.isError).toBe(true)
    expect(questions.state(agent)).toEqual({ active: [], settled: [] })

    const deferred = await questions.ask(agent, items, 'defer')
    const pending = (await agent.session.readEvents()).find((event) => event.type === 'tool/result' && event.data.message.toolCallId === deferred)
    assert.ok(pending?.type === 'tool/result' && pending.data.message.content[0].type === 'text')
    expect(JSON.parse(pending.data.message.content[0].text)).toMatchObject({ pending: true, callId: deferred })
    await handle.dispose()
    const { agent: reopened } = await resume(agent.id, capacityPresets.managed)
    expect(questions.state(reopened).active).toMatchObject([{ callId: deferred, state: 'continued' }])

    const cursor = reopened.session.seq
    expect(questions.answer(reopened, deferred, batch)).toBe(true)
    expect(questions.state(reopened).settled).toEqual([])
    reopened.cancel({ kind: 'user' })
    await reopened.whenIdle()
    const queued = (await reopened.session.readEvents(cursor))
      .flatMap((event) => (event.type === 'agent/inbox/spliced' ? event.data.inserted : []))
      .find(({ source }) => source.kind === 'user-question-reply')
    assert.ok(queued?.content[0].type === 'text')
    expect(questions.state(reopened).active).toMatchObject([{ callId: deferred, state: 'continued' }])
    expect(questions.state(reopened).settled).toEqual([])

    await send(reopened, queued.content[0].text)
    expect(questions.state(reopened).active).toMatchObject([{ callId: deferred, state: 'continued' }])
    expect(questions.state(reopened).settled).toEqual([])
    const requestCount = model.requests.length
    expect(questions.answer(reopened, deferred, batch)).toBe(true)
    await reopened.whenIdle()
    expect(questions.state(reopened)).toEqual({ active: [], settled: [{ callId: deferred, answers: batch.answers }] })
    const replies = (await reopened.session.readEvents()).flatMap((event) =>
      event.type === 'user/message' && event.data.source.kind === 'user-question-reply' ? [event.data] : []
    )
    expect(replies).toHaveLength(1)
    expect(replies[0].content).toEqual(queued.content)
    expect(model.requests).toHaveLength(requestCount + 1)
    expect(model.requests.at(-1)?.messages).toContainEqual(replies[0])
    expect(questions.answer(reopened, deferred, batch)).toBe(false)
  })
})

it('reopens an isolated per-record domain in a new host context', async () => {
  await withQuestionFixture(async ({ ctx, storageRoot }) => {
    const spec = defineDomain({
      name: 'fixture_question_receipts',
      version: 1,
      layout: 'per-record',
      tables: { receipts: domainTable(z.object({ callSeq: z.number().int(), resultSeq: z.number().int() })) },
    })
    const opened = await ctx.storageDomain.open(spec)
    expect(opened.table('receipts').get('fixture-call')).toBeUndefined()
    await opened.table('receipts').put('fixture-call', { callSeq: 7, resultSeq: 8 })
    await opened.close()

    const fresh = new Context()
    try {
      const storage = await mountQuestionStorage(fresh, storageRoot)
      const restored = await storage.open(spec)
      try {
        expect(restored.table('receipts').get('fixture-call')).toEqual({ callSeq: 7, resultSeq: 8 })
      } finally {
        await restored.close()
      }
    } finally {
      await fresh.fiber.dispose()
    }
  })
})
