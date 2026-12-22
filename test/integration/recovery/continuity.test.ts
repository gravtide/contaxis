import assert from 'node:assert/strict'
import { mkdir, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'
import { expect, it, vi } from 'vitest'
import { capacityPresets } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import {
  askForBasis,
  basisQuestion,
  choiceAnswer,
  choices,
  correctBasis,
  declareBasis,
  followAcceptance,
  interruption,
  readBasis,
  resumeAcceptance,
  revokeBasis,
} from '../../support/continuity-fixture'
import { withQuestionFixture, type QuestionFixture } from '../../support/question-fixture'
import {
  assertExcerpt,
  assertRows,
  body,
  lineSpan,
  occurrences,
  ordinaryTurn,
  originalRead,
  pairedRead,
  query,
  record,
  recordFile,
  row,
  toolResults,
} from '../../support/recovery-fixture'

const { readSlice } = vi.hoisted(() => ({ readSlice: vi.fn() }))

vi.mock(import('../../../src/dsh/recall/automatic-recall-position'), async (load) => {
  const original = await load()
  return {
    ...original,
    async inspectRecall(ctx, agent, reference, automatic) {
      const prepared = await original.inspectRecall(ctx, agent, reference, automatic)
      if (!automatic || prepared.kind !== 'replace') return prepared
      return {
        ...prepared,
        original: {
          ...prepared.original,
          read(span) {
            readSlice(span)
            return prepared.original.read(span)
          },
        },
      }
    },
  }
})

const managed = capacityPresets.managed
const basisId = 'acceptance-record'
const line16 = readBasis(16)
const line32 = readBasis(32)
const sample = '只查看纸张样张'
const signal = () => new AbortController().signal

async function readRecord(fixture: QuestionFixture, agent: Agent, file = recordFile, version = 0) {
  const path = join(fixture.workspace, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, record(version))
  const source = await originalRead(fixture.model, agent, file)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
  const reduced = await ordinaryTurn(fixture.model, agent, '继续整理读取结果。')
  assertExcerpt(reduced.messages, source, file, version)
  return source
}

async function addArchive(fixture: QuestionFixture, agent: Agent, file: string) {
  const lines = Array.from(
    { length: 64 },
    (_, index) =>
      'Crate inventory for archive ' + file + ', station ' + (index + 1) + '. Checked the label against the locally filed transit inventory and packing slip.'
  )
  await writeFile(join(fixture.workspace, file), lines.join('\r\n') + '\r\n')
  const archive = await originalRead(fixture.model, agent, file)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(archive.seq)?.complete).toBe(true)
  return archive
}

async function compact({ ctx, model }: QuestionFixture, agent: Agent) {
  const count = model.requests.length
  const start = agent.session.seq
  const execution = await ctx.commands.execute(agent, '/compact', [], signal())
  expect(execution?.result.kind, execution?.result.text).toBe('success')
  expect(model.requests).toHaveLength(count)
  const summary = (await agent.session.readEvents(start)).find((event) => event.type === 'compaction/summary')
  assert.ok(summary)
  expect(summary.data).toMatchObject({ sourceCommandId: execution?.commandId, provider: 'local', model: 'contaxis-handoff' })
  expect(summary.data.llmStreamCall).toBeUndefined()
  return summary
}

async function askBasis(fixture: QuestionFixture, agent: Agent, answer: readonly string[], id = basisId, labels = [line16, line32, sample]) {
  const start = fixture.model.requests.length
  const callId = await fixture.questions.ask(agent, [choices(id, labels)], choiceAnswer(id, ...answer), { prompt: askForBasis })
  expect(fixture.model.requests.slice(start).map(({ purpose, outcome }) => [purpose, outcome])).toEqual([
    [undefined, 'tool'],
    [undefined, 'answer'],
  ])
  const result = fixture.model.requests.at(-1)?.messages.find((message) => message.role === 'tool' && message.toolCallId === callId)
  assert.ok(result?.role === 'tool' && result.isError === false)
  return callId
}

it.each([
  { selected: [line16], added: true, follow: followAcceptance },
  { selected: [line16], added: true, follow: resumeAcceptance },
  { selected: [line32], added: false, follow: followAcceptance },
  { selected: [sample], added: false, follow: followAcceptance },
  { selected: [], added: false, follow: followAcceptance },
])('uses only the official selection $selected on the ordinary follow-up $follow', async ({ selected, added, follow }) => {
  await withQuestionFixture(async (fixture) => {
    const { model } = fixture
    const { agent } = await fixture.create('b2-official-selection', managed)
    const source = await readRecord(fixture, agent)
    await askBasis(fixture, agent, selected)
    const turn = (prompt: string) => ordinaryTurn(model, agent, prompt)
    assertExcerpt((await turn(interruption)).messages, source)
    const before = await toolResults(agent)
    readSlice.mockClear()
    const request = await turn(follow)
    assertRows(request.messages, pairedRead(request.messages, source), added ? [16, 32] : [32])
    expect(occurrences(request.messages, row(16))).toBe(added ? 1 : 0)
    expect(await toolResults(agent)).toHaveLength(before.length + Number(added))
    const span = { seq: source.seq, block: 0, ...lineSpan(source, 16) }
    expect(readSlice.mock.calls).toEqual(added ? [[span]] : [])

    readSlice.mockClear()
    const repeated = await turn(follow)
    assertRows(repeated.messages, pairedRead(repeated.messages, source), added ? [16, 32] : [32])
    expect(readSlice).not.toHaveBeenCalled()
    expect(await toolResults(agent)).toHaveLength(before.length + Number(added))
  })
})

it.each([
  { prompt: '帮我选择纸张和排版。', question: '给设计稿加哪一条脚注？', selected: line16 },
  { prompt: askForBasis, question: basisQuestion, selected: line16 + ' 或 ' + readBasis(18) + '（待现场确认）' },
])('does not infer acceptance authority from an unrelated or conditional answer: $selected', async ({ prompt, question, selected }) => {
  await withQuestionFixture(async (fixture) => {
    const { model, questions } = fixture
    const { agent } = await fixture.create('b2-unlinked-selection', managed)
    const source = await readRecord(fixture, agent)
    await questions.ask(agent, [choices('editing-options', [selected, sample], question)], choiceAnswer('editing-options', selected), { prompt })
    await ordinaryTurn(model, agent, interruption)
    const before = await toolResults(agent)
    const request = await ordinaryTurn(model, agent, followAcceptance)
    assertExcerpt(request.messages, source)
    expect(occurrences(request.messages, row(18))).toBe(0)
    expect(await toolResults(agent)).toEqual(before)
  })
})

it('keeps same-name sources unresolved even when the generic address is selected', async () => {
  await withQuestionFixture(async (fixture) => {
    const { model } = fixture
    const { agent } = await fixture.create('b2-ambiguous-source', managed)
    const east = 'east/record.txt'
    const west = 'west/record.txt'
    const first = await readRecord(fixture, agent, east)
    const second = await readRecord(fixture, agent, west, 9000)
    await askBasis(fixture, agent, [line16])
    const before = await toolResults(agent)
    const ambiguous = await ordinaryTurn(model, agent, followAcceptance)
    assertExcerpt(ambiguous.messages, first, east)
    assertExcerpt(ambiguous.messages, second, west, 9000)
    expect(await toolResults(agent)).toEqual(before)
  })
})

it('uses the latest confirmed choice after an interruption', async () => {
  await withQuestionFixture(async (fixture) => {
    const { model, questions } = fixture
    const { agent } = await fixture.create('b2-reselect', managed)
    const source = await readRecord(fixture, agent)
    await askBasis(fixture, agent, [line16])
    await ordinaryTurn(model, agent, interruption)
    const next = readBasis(18)
    await questions.ask(agent, [choices('renewed-basis', [line16, next])], choiceAnswer('renewed-basis', next), {
      prompt: '改选验收依据，请再让我选择一次。',
    })
    const request = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(request.messages, pairedRead(request.messages, source), [18, 32])
    expect(occurrences(request.messages, row(16))).toBe(0)
  })
})

it('counts only chosen evidence across a multi-question batch and separately by platform and version', async () => {
  await withQuestionFixture(async (fixture) => {
    const { model, questions } = fixture
    const { agent } = await fixture.create('b2-platforms', managed)
    const linux = 'v7/linux/record.txt'
    const windows = 'v7/windows/record.txt'
    const newer = 'v8/windows/record.txt'
    const linuxRead = await readRecord(fixture, agent, linux)
    const windowsRead = await readRecord(fixture, agent, windows, 9000)
    const newerRead = await readRecord(fixture, agent, newer, 8000)
    await ordinaryTurn(model, agent, query(16, linux))
    await ordinaryTurn(model, agent, query(16, newer))
    const linuxBasis = readBasis(16, linux)
    const windowsBasis = readBasis(16, windows)
    const newerBasis = readBasis(18, newer)
    const optional = choices('layout-note', [newerBasis, sample], '纸张备注栏要列哪项地址？')
    await questions.ask(
      agent,
      [{ ...choices('combined-sources', [linuxBasis, windowsBasis, newerBasis]), multi_select: true }, optional],
      {
        answers: [
          { id: 'combined-sources', selected: [linuxBasis, windowsBasis] },
          { id: optional.id, selected: [newerBasis] },
        ],
      },
      { prompt: askForBasis }
    )
    await ordinaryTurn(model, agent, interruption)
    const before = await toolResults(agent)
    const request = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(request.messages, pairedRead(request.messages, linuxRead, linux), [16, 32])
    assertRows(request.messages, pairedRead(request.messages, windowsRead, windows), [16, 32], 9000)
    assertRows(request.messages, pairedRead(request.messages, newerRead, newer), [16, 32], 8000)
    expect(occurrences(request.messages, row(18, 8000))).toBe(0)
    expect(await toolResults(agent)).toHaveLength(before.length + 1)
  })
})

it('retries the same follow-up only after an official late answer is admitted', async () => {
  await withQuestionFixture(async (fixture) => {
    const { model, questions } = fixture
    const { agent } = await fixture.create('b2-late-answer', managed)
    const source = await readRecord(fixture, agent)
    const question = choices('delayed-basis', [line16, line32])
    const answer = choiceAnswer(question.id, line16)
    const callId = await questions.ask(agent, [question], 'defer', { prompt: askForBasis })
    expect(questions.state(agent).active).toMatchObject([{ callId, state: 'continued' }])
    await ordinaryTurn(model, agent, interruption)
    const writes = await toolResults(agent)
    assertExcerpt((await ordinaryTurn(model, agent, followAcceptance)).messages, source)
    await ordinaryTurn(
      model,
      agent,
      JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId, questions: [question], answers: answer.answers })
    )
    assertExcerpt((await ordinaryTurn(model, agent, followAcceptance)).messages, source)
    expect(await toolResults(agent)).toEqual(writes)

    const beforeCancel = model.requests.length
    expect(questions.answer(agent, callId, answer)).toBe(true)
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(model.requests).toHaveLength(beforeCancel)
    expect(questions.state(agent).active).toMatchObject([{ callId, state: 'continued' }])

    const start = agent.session.seq
    const count = model.requests.length
    expect(questions.answer(agent, callId, answer)).toBe(true)
    await agent.whenIdle()
    expect(questions.state(agent)).toMatchObject({ active: [], settled: [{ callId }] })
    expect(model.requests.slice(count).map(({ purpose, outcome }) => [purpose, outcome])).toEqual([[undefined, 'answer']])
    const admitted = (await agent.session.readEvents(start)).find((event) => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
    assert.ok(admitted)
    expect(model.requests.at(-1)?.messages).toContainEqual(admitted.data)

    const retried = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(retried.messages, pairedRead(retried.messages, source), [16, 32])
  })
})

it('reuses an explicit ordinary basis following an unrelated question', async () => {
  await withQuestionFixture(async (fixture) => {
    const { model } = fixture
    const { agent } = await fixture.create('b2-ordinary-basis', managed)
    const source = await readRecord(fixture, agent)
    await ordinaryTurn(model, agent, declareBasis(16))
    await ordinaryTurn(model, agent, interruption)
    const request = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(request.messages, pairedRead(request.messages, source), [16, 32])
    const before = await toolResults(agent)
    const repeated = await ordinaryTurn(model, agent, resumeAcceptance)
    assertRows(repeated.messages, pairedRead(repeated.messages, source), [16, 32])
    expect(await toolResults(agent)).toEqual(before)
  })
})

it('follows an exact correction without reviving the earlier basis on replay or explicit historical recall', async () => {
  await withQuestionFixture(async (fixture) => {
    const { create, model } = fixture
    const { agent } = await create('b2-exact-correction', managed)
    const source = await readRecord(fixture, agent)
    const earlier = declareBasis(16)
    const corrected = declareBasis(18)
    const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: earlier }] })
    agent.followup(input)
    await agent.whenIdle()
    await ordinaryTurn(model, agent, correctBasis(earlier, corrected))
    await ordinaryTurn(model, agent, interruption)

    const first = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(first.messages, pairedRead(first.messages, source), [18, 32])
    expect(occurrences(first.messages, row(16))).toBe(0)
    const beforeReplay = (await toolResults(agent)).length
    const count = model.requests.length
    agent.followup(input)
    await agent.whenIdle()
    expect(model.requests.slice(count).map(({ purpose, outcome }) => [purpose, outcome])).toEqual([[undefined, 'answer']])
    const replayed = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(replayed.messages, pairedRead(replayed.messages, source), [18, 32])
    expect(occurrences(replayed.messages, row(16))).toBe(0)
    expect(await toolResults(agent)).toHaveLength(beforeReplay)

    const historical = await ordinaryTurn(model, agent, query(16))
    assertRows(historical.messages, pairedRead(historical.messages, source), [16, 18, 32])
    const afterRecall = await toolResults(agent)
    const continued = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(continued.messages, pairedRead(continued.messages, source), [16, 18, 32])
    expect(await toolResults(agent)).toEqual(afterRecall)
  })
})

it.each([revokeBasis(declareBasis(16)), '原来的验收依据取消了，稍后再定。', '可能要调整验收依据，等现场确认后再决定范围。'])(
  'does not resurrect an effective basis after %s',
  async (stop) => {
    await withQuestionFixture(async (fixture) => {
      const { model } = fixture
      const { agent } = await fixture.create('b2-revoked-basis', managed)
      const source = await readRecord(fixture, agent)
      await ordinaryTurn(model, agent, declareBasis(16))
      await ordinaryTurn(model, agent, stop)
      await ordinaryTurn(model, agent, interruption)
      const before = await toolResults(agent)
      assertExcerpt((await ordinaryTurn(model, agent, followAcceptance)).messages, source)
      expect(await toolResults(agent)).toEqual(before)
      const history = await ordinaryTurn(model, agent, query(16))
      assertRows(history.messages, pairedRead(history.messages, source), [16, 32])
      const after = await toolResults(agent)
      const continued = await ordinaryTurn(model, agent, followAcceptance)
      assertRows(continued.messages, pairedRead(continued.messages, source), [16, 32])
      expect(await toolResults(agent)).toEqual(after)
    })
  }
)

it.each(['manual', 'pressure'])('protects an upcoming acceptance read across %s compaction and reopen, then releases it on withdrawal', async (mode) => {
  await withQuestionFixture(async (fixture) => {
    const { ctx, model, resume } = fixture
    const handle = await fixture.create('b2-protected-cut', managed)
    const { agent } = handle
    const archive = await addArchive(fixture, agent, 'inventory.txt')
    const source = await readRecord(fixture, agent, 'bench/record.txt')
    const selected = readBasis(16, 'bench/record.txt')
    await askBasis(fixture, agent, [selected], 'protected-basis', [selected, sample])
    const start = agent.session.seq
    if (mode === 'manual') await compact(fixture, agent)
    else {
      const prior = model.requests.at(-1)
      assert.ok(prior)
      const window = prior.estimatedInputTokens - Math.ceil(ctx.tokenMeter.estimateMessage(archive.data.message) / 4)
      model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
      try {
        const request = await ordinaryTurn(model, agent, interruption)
        expect(request.estimatedInputTokens).toBeLessThanOrEqual(window)
      } finally {
        model.setRoute('fixture', { contextWindow: 100_000 })
      }
    }
    const adopted = (await agent.session.readEvents(start)).find((event) => event.type === 'compaction/summary')
    assert.ok(adopted, 'The fixture must reach an actual compaction')
    if (mode === 'pressure') expect(adopted.data.sourceCommandId).toBeUndefined()
    expect(adopted.data.shadowedSeqs).toContain(archive.seq)
    expect(agent.session.deriveMessages().some(({ id }) => id === source.data.message.id)).toBe(true)
    const id = agent.id
    await handle.dispose()
    await writeFile(join(fixture.workspace, 'bench/record.txt'), record(9000))
    const reopened = (await resume(id, managed)).agent
    const request = await ordinaryTurn(model, reopened, followAcceptance)
    assertRows(request.messages, pairedRead(request.messages, source, 'bench/record.txt'), [16, 32])
    expect(occurrences(request.messages, row(16, 9000))).toBe(0)

    await ordinaryTurn(model, reopened, '原来的验收依据取消了，稍后再定。')
    await addArchive(fixture, reopened, 'final-inventory.txt')
    await compact(fixture, reopened)
    const continued = await ordinaryTurn(model, reopened, followAcceptance)
    expect(continued.messages.some(({ id }) => id === source.data.message.id)).toBe(false)
    expect(occurrences(continued.messages, row(16))).toBe(0)
  })
})

it('releases the superseded source after historical recall without losing the corrected source in another checkpoint', async () => {
  await withQuestionFixture(async (fixture) => {
    const { model, resume } = fixture
    const handle = await fixture.create('b2-revision-checkpoints', managed)
    const { agent } = handle
    await addArchive(fixture, agent, 'initial-inventory.txt')
    const supersededFile = 'preflight.txt'
    const currentFile = 'relay.txt'
    const superseded = await readRecord(fixture, agent, supersededFile)
    const current = await readRecord(fixture, agent, currentFile, 9000)
    const previous = declareBasis(16, supersededFile)
    const corrected = declareBasis(18, currentFile)
    await ordinaryTurn(model, agent, previous)
    await compact(fixture, agent)
    expect(agent.session.deriveMessages().some(({ id }) => id === superseded.data.message.id)).toBe(true)

    await ordinaryTurn(model, agent, correctBasis(previous, corrected))
    const history = await ordinaryTurn(model, agent, query(16, supersededFile))
    assertRows(history.messages, pairedRead(history.messages, superseded, supersededFile), [16])
    await addArchive(fixture, agent, 'subsequent-inventory.txt')
    await compact(fixture, agent)
    const id = agent.id
    await handle.dispose()

    const reopened = (await resume(id, managed)).agent
    const request = await ordinaryTurn(model, reopened, followAcceptance)
    assertRows(request.messages, pairedRead(request.messages, current, currentFile), [18, 32], 9000)
    expect(request.messages.some(({ id }) => id === superseded.data.message.id)).toBe(false)
    expect(occurrences(request.messages, row(16))).toBe(0)
  })
})

it('preserves the live basis when an exact withdrawal is rejected before admission', async () => {
  await withQuestionFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent } = await fixture.create('b2-rejected-withdrawal', managed)
    const source = await readRecord(fixture, agent)
    const selected = declareBasis(16)
    await ordinaryTurn(model, agent, selected)
    const writes = await toolResults(agent)
    const calls = model.requests.length
    const stop = ctx.on(
      'agent/pre-step',
      async ({ agent: subject }, next) => {
        const result = await next()
        return subject === agent ? { kind: 'reject' } : result
      },
      { prepend: true }
    )
    try {
      await send(agent, revokeBasis(selected))
    } finally {
      stop()
      agent.inbox.clear()
    }
    expect(model.requests).toHaveLength(calls)
    expect(await toolResults(agent)).toEqual(writes)
    const request = await ordinaryTurn(model, agent, followAcceptance)
    assertRows(request.messages, pairedRead(request.messages, source), [16, 32])
  })
})

it.each(['retained', 'missing'])('reopens a retired choice with %s explicit confirmation evidence', async (witness) => {
  await withQuestionFixture(async (fixture) => {
    const { ctx, model, resume, storageRoot } = fixture
    const handle = await fixture.create('b2-retired-basis', managed)
    const { agent } = handle
    const source = await readRecord(fixture, agent)
    await addArchive(fixture, agent, 'initial-archive.txt')
    await compact(fixture, agent)
    expect(agent.session.deriveMessages().some(({ id }) => id === source.data.message.id)).toBe(false)
    await askBasis(fixture, agent, [line16])
    await ordinaryTurn(model, agent, interruption)
    await addArchive(fixture, agent, 'question-archive.txt')
    await compact(fixture, agent)
    const id = agent.id
    await handle.dispose()
    if (witness === 'missing') {
      // Keep the genuine M4-A handoff and JSONL, but withdraw the separate per-call witness.
      const directory = join(storageRoot, 'contaxis_question_observations', 'calls')
      const calls = (await readdir(directory)).filter((name) => name.endsWith('.json'))
      expect(calls).toHaveLength(1)
      const facilities = [...(ctx.registry.get(storageDomain)?.fibers ?? [])]
      expect(facilities).toHaveLength(1)
      await facilities[0].dispose()
      await rename(join(directory, calls[0]), join(storageRoot, 'removed-confirmation.json'))
      await ctx.plugin(storageDomain, { backend: 'json' })
    }
    await writeFile(join(fixture.workspace, recordFile), record(9000))
    const reopened = (await resume(id, managed)).agent
    const start = reopened.session.seq
    const writes = await toolResults(reopened)
    const request = await ordinaryTurn(model, reopened, followAcceptance)
    expect(occurrences(request.messages, row(16))).toBe(0)
    expect(await toolResults(reopened)).toEqual(writes)
    const checkpoint = request.messages.find((message) => message.source?.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    expect(body(checkpoint)).toContain(line16)
    const admitted = (await reopened.session.readEvents(start)).filter((event) => event.type === 'user/message')
    expect(admitted.map(({ data }) => [data.source.kind, body(data)])).toEqual([['user', followAcceptance]])
    const { start: from, end: to } = lineSpan(source, 16)
    const address = '#' + source.seq + ' block 0 [' + from + ',' + to + ')'
    const count = model.requests.length
    const visible = reopened.session.deriveMessages()
    const inspected = await ctx.commands.execute(reopened, '/contaxis inspect', [], signal())
    expect(inspected?.result.kind).toBe('success')
    if (witness === 'retained') expect(inspected?.result.text).toContain(address)
    else {
      expect(inspected?.result.text).toContain('The current verification basis needs confirmation.')
      expect(inspected?.result.text).not.toContain(address)
    }
    expect(inspected?.result.text).not.toContain(row(16))
    expect(model.requests).toHaveLength(count)
    expect(reopened.session.deriveMessages()).toEqual(visible)
  })
})
