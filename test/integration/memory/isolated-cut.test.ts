import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import { selectSafeCut, surfaceCut } from '../../../src/compaction/selection'
import { extractEvidence } from '../../../src/dsh/engine/evidence'
import { capacityPresets } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { withQuestionFixture, type QuestionFixture } from '../../support/question-fixture'
import { readFileThroughAgent } from '../../support/read-fixture'

const rejectedQuestion = [
  {
    id: 'format',
    question: 'Which export format is suitable for the rehearsal?',
    options: [{ label: 'PDF' }, { label: 'Text' }],
  },
]
const outputTokens = 128
const stimulus = 'Summarize the independent runner observations for the next shift.'

async function recordRead(fixture: QuestionFixture, agent: Agent, name: string, prompt: string, lines = 55) {
  const file = name + '.log'
  const rows = Array.from({ length: lines }, (_, row) =>
    row === 11 ? `status=FAIL target=${name} evidence=RUN-342` : `Reading ${row} from ${name}: the recorded diagnostic stayed within the local tolerance.`
  )
  await writeFile(join(fixture.workspace, file), rows.join('\n'))
  await readFileThroughAgent(fixture.model, agent, { file_path: file }, prompt)
  const result = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
  assert.ok(result?.type === 'tool/result' && !result.data.message.isError)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return result
}

it.each([
  { barrier: 'cancelled question', window: 2000 },
  { barrier: 'retained read', window: 2450 },
])('switches to a smaller model while preserving the first $barrier', async ({ barrier, window }) => {
  await withQuestionFixture(async (fixture) => {
    const { create, model, questions } = fixture
    const { agent } = await create('isolated-cut', capacityPresets.managed, { maxTokens: outputTokens })
    const { session } = agent
    if (barrier === 'cancelled question') await questions.ask(agent, rejectedQuestion, 'cancel')
    else await recordRead(fixture, agent, 'original', 'Keep the full original result verbatim.', 18)
    const protectedPrefix = [...session.surface.nodes].filter((seq) => !session.surface.systemNodes.some((node) => node.seq === seq))
    const firstResult = (await session.readEvents()).find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
    assert.ok(firstResult?.type === 'tool/result')
    expect(firstResult.data.message.isError).toBe(barrier === 'cancelled question')

    const east = await recordRead(fixture, agent, 'east', 'Review the independent eastern runner.')
    const west = await recordRead(fixture, agent, 'west', 'Review the independent western runner.')
    expect(model.requests.at(-1)!.estimatedInputTokens).toBeGreaterThan(window)
    const beforeSwitch = model.requests.length
    model.setRoute('short-window', { contextWindow: window, maxInputTokens: window - outputTokens })
    agent.model.select({ provider: 'fixture', model: 'short-window' })
    await send(agent, stimulus)

    expect(model.requests).toHaveLength(beforeSwitch + 1)
    const dispatched = model.requests.at(-1)
    expect(dispatched).toMatchObject({ model: 'short-window', outcome: 'answer' })
    expect(dispatched?.messages).toContainEqual(firstResult.data.message)
    const events = await session.readEvents()
    const summaries = events.filter((event) => event.type === 'compaction/summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0].data.shadowedSeqs).toEqual(expect.arrayContaining([east.seq, west.seq]))
    expect(summaries[0].data.shadowedSeqs.some((seq) => protectedPrefix.includes(seq))).toBe(false)
    expect(session.surface.nodes).toEqual(expect.arrayContaining(protectedPrefix))
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const verified = await extractEvidence(session, [checkpoint.seq])
    expect(verified?.filter(({ role }) => role === 'tool').map(({ seq }) => seq)).toEqual([east.seq, west.seq])
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
  })
})

it('keeps a failed question and stops safely when no independent closed history can pay for the switch', async () => {
  await withQuestionFixture(async ({ create, model, questions }) => {
    const { agent } = await create('isolated-cut-no-fit', capacityPresets.managed, { maxTokens: outputTokens })
    await questions.ask(agent, rejectedQuestion, 'cancel')
    const before = [...agent.session.surface.nodes]
    const previousCalls = model.requests.length
    model.setRoute('short-window', { contextWindow: 2000, maxInputTokens: 2000 - outputTokens })
    agent.model.select({ provider: 'fixture', model: 'short-window' })
    const input = stimulus.repeat(175)
    await send(agent, input)

    const events = await agent.session.readEvents()
    expect(model.requests).toHaveLength(previousCalls)
    expect(events.filter((event) => event.type === 'compaction/summary')).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED' } } } })
    expect(agent.session.surface.nodes).toEqual(before)
    expect(agent.inbox.nextTurn).toEqual([expect.objectContaining({ content: [{ type: 'text', text: input }] })])
  })
})

it('keeps a correction tied to the retained prefix while allowing the independent candidate', async () => {
  await withQuestionFixture(async (fixture) => {
    const { create, model, questions } = fixture
    const { agent } = await create('isolated-cut-crossing', capacityPresets.managed, { maxTokens: outputTokens })
    const { session } = agent
    const original = 'Use the archived index.'
    const correction = `Correction: replace my earlier instruction "${original}" with "Use the reconciled index.".`
    await questions.ask(agent, rejectedQuestion, 'cancel', { prompt: original })
    const dependent = await recordRead(fixture, agent, 'index', correction, 55)
    const independent = await recordRead(fixture, agent, 'runner', 'Review the independent runner.', 55)
    const next = model.requests.length
    const window = model.requests.at(-1)!.estimatedInputTokens - 300 + outputTokens
    model.setRoute('short-window', { contextWindow: window, maxInputTokens: window - outputTokens })
    agent.model.select({ provider: 'fixture', model: 'short-window' })
    await send(agent, stimulus)

    const events = await session.readEvents()
    const summaries = events.filter((event) => event.type === 'compaction/summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0].data.shadowedSeqs).toContain(independent.seq)
    expect(summaries[0].data.shadowedSeqs).not.toContain(dependent.seq)
    expect(model.requests).toHaveLength(next + 1)
    const delivered = model.requests.at(-1)
    expect(delivered).toMatchObject({ model: 'short-window', outcome: 'answer' })
    expect(delivered?.messages).toContainEqual(dependent.data.message)
    for (const text of [original, correction]) {
      expect(
        delivered?.messages.some((message) => message.role === 'user' && message.content.some((block) => block.type === 'text' && block.text === text))
      ).toBe(true)
    }
  })
})

it('still evaluates another range with the same number of nodes after the first fails verification', async () => {
  const order = [4, 15, 37, 51, 90]
  const first = surfaceCut(order, 1, 3, 'user-turn')
  const second = surfaceCut(order, 3, 5, 'user-turn')
  const tried: number[] = []
  const selected = await selectSafeCut(
    { B: 90, U: 180, fixedTokens: 20, inputTokens: 200 },
    { kind: 'evaluate', hard: true, growth: 0, limits: [90] },
    [first, second],
    (cut) => {
      tried.push(cut.startSeq)
      return cut.startSeq === first.startSeq ? [] : [{ inputTokens: 100, value: 'verified' }]
    }
  )
  expect(tried).toEqual([first.startSeq, second.startSeq])
  expect(selected).toMatchObject({ kind: 'selected', cut: second })
})
