import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import { parseHandoffManifest } from '../../../src/compaction/handoff'
import { capacityPresets } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { withQuestionFixture, type QuestionFixture } from '../../support/question-fixture'
import { readFileThroughAgent } from '../../support/read-fixture'

const wideWindow = 100_000
const item = {
  id: 'schedule',
  question: 'Which delivery window applies to the rehearsal copies?',
  options: [{ label: 'Saturday', description: 'For the rehearsal copies only.' }, { label: 'Sunday' }],
}
const cancelledAnswer = { answers: [{ id: item.id, selected: ['Sunday'] }] }
const acceptedAnswer = { answers: [{ id: item.id, selected: ['Saturday'] }] }

async function addReducibleHistory(fixture: QuestionFixture, agent: Agent, file: string) {
  const { ctx, model, workspace } = fixture
  const before = agent.session.seq
  const rows = Array.from(
    { length: 64 },
    (_, index) => `Shipment archive ${index + 1}. A reviewer transcribed the inert archived packaging checklist and scanned its old cover page.`
  )
  await writeFile(join(workspace, file), rows.join('\r\n') + '\r\n')
  await readFileThroughAgent(model, agent, { file_path: file }, `Consult the shipment archive ${file}.`)
  const result = (await agent.session.readEvents(before)).find((event) => event.type === 'tool/result')
  assert.ok(result?.type === 'tool/result' && result.data.message.isError === false)
  await expect.poll(() => read(ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return ctx.tokenMeter.estimateMessage(result.data.message)
}

async function inducePressure({ model }: QuestionFixture, agent: Agent, removableTokens: number, prompt: string) {
  const before = model.requests.at(-1)
  assert.ok(before)
  const modelId = agent.model.current()?.model
  assert.ok(modelId)
  const window = before.estimatedInputTokens - Math.ceil(removableTokens / 4)
  expect(window).toBeGreaterThan(0)
  const start = agent.session.seq
  const requests = model.requests.length
  try {
    model.setRoute(modelId, { contextWindow: window, maxInputTokens: window })
    await send(agent, prompt)
  } finally {
    model.setRoute(modelId, { contextWindow: wideWindow })
  }
  const sequence = await agent.session.readEvents(start)
  const adoption = sequence.find((event) => event.type === 'compaction/summary')
  assert.ok(adoption, 'Ordinary pressure should adopt a checkpoint for: ' + prompt)
  const opening = sequence.find((event) => event.type === 'compaction/start')
  assert.ok(opening?.type === 'compaction/start')
  expect(opening.data.turn).not.toBeNull()
  expect(opening.data.sourceCommandId).toBeUndefined()
  const input = sequence.find((event) => event.type === 'user/message' && event.data.source.kind === 'user')
  assert.ok(input)
  expect(adoption.seq).toBeLessThan(input.seq)
  expect(model.requests).toHaveLength(requests + 1)
  const request = model.requests.at(-1)
  assert.ok(request)
  expect(request).toMatchObject({ outcome: 'answer', purpose: undefined })
  expect(request.estimatedInputTokens).toBeLessThan(before.estimatedInputTokens)
  expect(request.estimatedInputTokens).toBeLessThanOrEqual(window)
  return { adoption, request }
}

function checkpointText(request: Awaited<ReturnType<typeof inducePressure>>['request']) {
  return request.messages
    .flatMap((message) =>
      message.role === 'user' && message.source?.kind === 'compact-checkpoint'
        ? message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
        : []
    )
    .join('\n')
}

it.each(['late reply', 'pasted text'] as const)('automatically retires a timed question, then compacts again after %s', async (mode) => {
  await withQuestionFixture(async (fixture) => {
    const { ctx, create, resume, model, questions } = fixture
    const handle = await create('timed-question-auto', capacityPresets.managed)
    const { agent } = handle
    const callId = await questions.ask(agent, [item], 'defer')
    const original = (await agent.session.readEvents()).find((event) => event.type === 'tool/result' && event.data.message.toolCallId === callId)
    assert.ok(original?.type === 'tool/result')
    expect(questions.state(agent).active).toMatchObject([{ callId, state: 'continued' }])
    expect(model.requests.at(-1)?.messages).toContainEqual(original.data.message)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    const first = await inducePressure(fixture, agent, await addReducibleHistory(fixture, agent, 'initial-archive.txt'), 'Continue the shipment review.')
    expect(first.adoption.data.shadowedSeqs).toContain(original.seq)
    expect(agent.session.surface.nodes).not.toContain(original.seq)
    expect(first.request.messages).not.toContainEqual(original.data.message)
    const pendingManifest = parseHandoffManifest(first.adoption.data.rawOutput)
    expect.soft(pendingManifest?.sources.find(({ seq }) => seq === original.seq)).toMatchObject({
      role: 'tool',
      question: { form: 'pending' },
    })
    const beforeReopen = checkpointText(first.request)
    expect.soft(beforeReopen).toContain(item.question)
    expect.soft(beforeReopen).toContain('awaiting a reply')
    expect.soft(beforeReopen).toContain(item.options[0].description)

    const id = agent.session.id
    await handle.dispose()
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    expect(questions.state(reopened).active).toMatchObject([{ callId, state: 'continued' }])
    const cursor = reopened.session.seq
    const beforeCancel = model.requests.length
    expect(questions.answer(reopened, callId, cancelledAnswer)).toBe(true)
    reopened.cancel({ kind: 'user' })
    await reopened.whenIdle()
    expect(questions.state(reopened)).toMatchObject({ active: [{ callId, state: 'continued' }], settled: [] })
    expect(model.requests).toHaveLength(beforeCancel)
    expect((await reopened.session.readEvents(cursor)).some((event) => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')).toBe(
      false
    )

    // This is exactly what the official late-reply service would put into a user text block.
    const pasted = JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId, questions: [item], answers: acceptedAnswer.answers })
    if (mode === 'late reply') {
      expect(questions.answer(reopened, callId, acceptedAnswer)).toBe(true)
      await reopened.whenIdle()
      expect(questions.state(reopened)).toEqual({ active: [], settled: [{ callId, answers: acceptedAnswer.answers }] })
    } else {
      await send(reopened, pasted)
      expect(questions.state(reopened)).toMatchObject({ active: [{ callId, state: 'continued' }], settled: [] })
    }
    const admitted = (await reopened.session.readEvents(cursor)).find(
      (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === pasted)
    )
    assert.ok(admitted?.type === 'user/message')
    expect(admitted.data.source.kind).toBe(mode === 'late reply' ? 'user-question-reply' : 'user')
    expect(model.requests.at(-1)?.messages).toContainEqual(admitted.data)
    const answerRequest = model.requests.at(-1)
    assert.ok(answerRequest)
    expect(checkpointText(answerRequest)).toBe(beforeReopen)

    const second = await inducePressure(
      fixture,
      reopened,
      await addReducibleHistory(fixture, reopened, 'followup-archive.txt'),
      'Continue checking the delivery run.'
    )
    expect(second.adoption.data.shadowedSeqs).toContain(admitted.seq)
    const manifest = parseHandoffManifest(second.adoption.data.rawOutput)
    assert.ok(manifest)
    const accepted = manifest.sources.find(({ seq }) => seq === admitted.seq)
    expect(accepted?.role).toBe('user')
    const summaries = checkpointText(second.request)
    expect(summaries).toContain(item.question)
    expect(second.request.messages).not.toContainEqual(admitted.data)
    expect(second.request.messages).not.toContainEqual(original.data.message)
    if (mode === 'late reply') {
      expect(accepted).toMatchObject({ question: { form: 'late' } })
      expect(summaries).toContain('late user reply')
      expect(summaries).toContain('user selected ["Saturday"')
      expect(summaries).toContain(item.options[0].description)
      expect(summaries).not.toContain('awaiting a reply when the foreground wait ended')
      expect(questions.state(reopened).active).toEqual([])
    } else {
      expect(accepted).not.toHaveProperty('question')
      expect(summaries).toContain('awaiting a reply')
      expect(summaries).not.toContain('late user reply')
      expect(summaries).not.toContain('user selected')
      expect(questions.state(reopened).active).toMatchObject([{ callId, state: 'continued' }])
    }
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    expect((await reopened.session.readEvents()).some((event) => event.type === 'command/run')).toBe(false)
  })
})

it('keeps a temporary permission and a separate outstanding check available through an automatic handoff', async () => {
  await withQuestionFixture(async (fixture) => {
    const { create, model } = fixture
    const { agent } = await create('scoped-permission-auto', capacityPresets.managed)
    const permission = 'For the rehearsal only, the dispatch team may use the loading ramp after 18:00.'
    const obligation = 'Keep the portable ramp inspection unresolved until a supervisor signs the safety checklist.'
    await send(agent, permission)
    await send(agent, obligation)
    const original = (await agent.session.readEvents()).filter((event) => event.type === 'user/message' && event.data.source.kind === 'user')
    expect(original).toHaveLength(2)
    const { adoption, request } = await inducePressure(
      fixture,
      agent,
      await addReducibleHistory(fixture, agent, 'permission-archive.txt'),
      'Continue the dispatch preparation.'
    )
    expect(adoption.data.shadowedSeqs).toEqual(expect.arrayContaining(original.map(({ seq }) => seq)))
    const manifest = parseHandoffManifest(adoption.data.rawOutput)
    assert.ok(manifest)
    for (const source of original) {
      expect(manifest.sources).toContainEqual(expect.objectContaining({ seq: source.seq, role: 'user' }))
    }
    const text = checkpointText(request)
    expect(text).toContain(permission)
    expect(text).toContain(obligation)
    await send(agent, 'What remains open for the dispatch preparation?')
    const next = model.requests.at(-1)
    assert.ok(next)
    expect(checkpointText(next)).toContain(permission)
    expect(checkpointText(next)).toContain(obligation)
    expect(model.requests).toHaveLength(6)
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
  })
})
