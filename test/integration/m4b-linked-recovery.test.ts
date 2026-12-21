import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { questionServiceFor } from '../../src/dsh/question-service'
import { capacityPresets } from '../support/capacity-fixture'
import { read } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'
import { withQuestionFixture, type ModelQuestion, type QuestionFixture } from '../support/question-fixture'
import {
  assertExcerpt,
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
} from '../support/recovery-fixture'

const address = (line: number) => '首次读取 ' + recordFile + ' 的第 ' + line + ' 行'
const instruction = (line: number) => '验收依据采用' + address(line) + '。'
const follow = '按刚才确认的方案继续验收。'
const followEnglish = 'Resume verification using the previously confirmed plan.'
const choose = '请让我选择验收依据。'
const criteria: ModelQuestion = {
  id: 'evidence-choice',
  question: '用哪一项作为验收依据？',
  options: [{ label: address(16) }, { label: address(32) }],
}
const unrelated: ModelQuestion = {
  id: 'paper-size',
  question: '样张用哪种纸张尺寸？',
  options: [{ label: 'A4' }, { label: 'A5' }],
}
const signal = () => new AbortController().signal

async function seed(fixture: QuestionFixture, id: string) {
  const { ctx, create, model, workspace } = fixture
  await writeFile(join(workspace, recordFile), record())
  const handle = await create(id, capacityPresets.managed)
  const { agent } = handle
  const source = await originalRead(model, agent)
  await expect.poll(() => read(ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
  const reduced = await ordinaryTurn(model, agent, '先检查这份记录。')
  assertExcerpt(reduced.messages, source)
  return { ...handle, source }
}

it.each(['selected', 'covered', 'skipped', 'unrelated', 'qualified', 'pending', 'late'] as const)(
  'uses verified regular, multi-question and delayed answers only within their task (%s)',
  async (mode) => {
    await withQuestionFixture(async (fixture) => {
      const { questions, model } = fixture
      const { agent, source } = await seed(fixture, 'linked-question-' + mode)
      const question =
        mode === 'qualified' ? { ...criteria, options: [{ label: address(16), description: '如果切换到新版才采用。' }, { label: address(32) }] } : criteria
      const selected = mode === 'skipped' ? [] : [address(mode === 'covered' ? 32 : 16)]
      const answers = {
        answers: [
          { id: question.id, selected },
          { id: unrelated.id, selected: ['A5'] },
        ],
      }
      const call = await questions.ask(agent, [unrelated, question], mode === 'late' || mode === 'pending' ? 'defer' : answers, {
        prompt: mode === 'unrelated' ? '先帮我选择样张打印尺寸。' : choose,
      })
      if (mode === 'late') {
        assert.ok(questions.answer(agent, call, answers))
        await agent.whenIdle()
        expect(questions.state(agent).settled).toContainEqual(expect.objectContaining({ callId: call }))
      }
      await ordinaryTurn(model, agent, '临时插问，样张页码要不要留空？')
      const before = await toolResults(agent)
      const request = await ordinaryTurn(model, agent, mode === 'late' ? followEnglish : follow)
      const paired = pairedRead(request.messages, source)
      expect(occurrences([paired], row(16))).toBe(mode === 'selected' || mode === 'late' ? 1 : 0)
      expect(occurrences([paired], row(32))).toBe(1)
      expect((await toolResults(agent)).length - before.length).toBe(mode === 'selected' || mode === 'late' ? 1 : 0)
    })
  }
)

it.each(['correction', 'revoke', 'ambiguous', 'undecided'] as const)(
  'rechecks committed revisions, and historical requests and repeated user IDs do not reactivate the old basis (%s)',
  async (mode) => {
    await withQuestionFixture(async (fixture) => {
      const { model } = fixture
      const { agent, source } = await seed(fixture, 'linked-revision-' + mode)
      const original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: instruction(16) }] })
      agent.followup(original)
      await agent.whenIdle()
      const change =
        mode === 'correction'
          ? '更正：把我之前的要求“' + instruction(16) + '”改为“' + instruction(18) + '”。'
          : mode === 'revoke'
            ? '撤销我之前的要求“' + instruction(16) + '”。'
            : mode === 'ambiguous'
              ? instruction(18)
              : '原来的验收依据取消了，稍后再定。'
      await ordinaryTurn(model, agent, change)
      agent.followup(original)
      await agent.whenIdle()
      const request = await ordinaryTurn(model, agent, follow)
      const paired = pairedRead(request.messages, source)
      expect(occurrences([paired], row(16))).toBe(0)
      expect(occurrences([paired], row(18))).toBe(mode === 'correction' ? 1 : 0)

      const history = await ordinaryTurn(model, agent, query(16))
      expect(occurrences([pairedRead(history.messages, source)], row(16))).toBe(1)
      const before = await toolResults(agent)
      const resumed = await ordinaryTurn(model, agent, follow)
      expect(occurrences([pairedRead(resumed.messages, source)], row(18))).toBe(mode === 'correction' ? 1 : 0)
      expect(await toolResults(agent)).toEqual(before)
    })
  }
)

it('keeps an explicitly selected line through M2 while releasing unrelated rows', async () => {
  await withQuestionFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('linked-proposed-m2', capacityPresets.managed)
    await writeFile(join(workspace, recordFile), record())
    const source = await originalRead(model, agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
    const selected = await ordinaryTurn(model, agent, instruction(16))
    const paired = pairedRead(selected.messages, source)
    expect(occurrences([paired], row(16))).toBe(1)
    expect(occurrences([paired], row(23))).toBe(0)
    expect(occurrences([paired], row(32))).toBe(1)
    const after = await toolResults(agent)
    const resumed = await ordinaryTurn(model, agent, follow)
    expect(occurrences([pairedRead(resumed.messages, source)], row(16))).toBe(1)
    expect(await toolResults(agent)).toEqual(after)
  })
})

it('recovers the verified question after reopen without reading the new file version', async () => {
  await withQuestionFixture(async (fixture) => {
    const { ctx, model, questions, resume, workspace } = fixture
    const { agent, source, dispose } = await seed(fixture, 'linked-question-reopen')
    const call = await questions.ask(agent, [criteria], { answers: [{ id: criteria.id, selected: [address(16)] }] }, { prompt: choose })
    const answer = (await toolResults(agent)).find(({ data }) => data.message.toolCallId === call)
    assert.ok(answer)
    expect(await questionServiceFor(agent.session)?.result(agent.session, answer)).toMatchObject({ form: 'immediate' })
    const id = agent.id
    await dispose()
    await writeFile(join(workspace, recordFile), record(9000))
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    const request = await ordinaryTurn(model, reopened, follow)
    const paired = pairedRead(request.messages, source)
    const inspected = await ctx.commands.execute(reopened, '/contaxis inspect', [], signal())
    expect(occurrences([paired], row(16)), inspected?.result.text).toBe(1)
    expect(occurrences([paired], row(16, 9000))).toBe(0)
  })
})

it('locates a confirmed exact dependency even when the original tool group was already retired', async () => {
  await withQuestionFixture(async ({ ctx, create, model, questions, resume, workspace }) => {
    const { agent, dispose } = await create('linked-history-reopen', capacityPresets.managed)
    await writeFile(join(workspace, recordFile), record())
    const source = await originalRead(model, agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
    const compact = await ctx.commands.execute(agent, '/contaxis compact', [], signal())
    expect(compact?.result.kind, compact?.result.text).toBe('success')
    expect(agent.session.surface.nodes).not.toContain(source.seq)
    await questions.ask(agent, [criteria], { answers: [{ id: criteria.id, selected: [address(16)] }] }, { prompt: choose })
    const id = agent.id
    await dispose()
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    const result = await ordinaryTurn(model, reopened, follow)
    expect(
      occurrences(
        result.messages.filter(({ role }) => role === 'tool'),
        row(16)
      )
    ).toBe(0)
    const inspected = await ctx.commands.execute(reopened, '/contaxis inspect', [], signal())
    const span = lineSpan(source, 16)
    const exact = '#' + source.seq + ' block 0 [' + span.start + ',' + span.end + ')'
    expect(inspected?.result.text?.split('\n').find((line) => line.startsWith('Recall blocked:'))).toContain(exact)

    model.enqueue(reopened, { outcome: 'tool', tool: { name: 'contaxis_recall', arguments: { seq: source.seq, block: 0, ...span } } })
    await send(reopened, '核查历史工具来源。')
    const latest = model.requests.at(-1)
    assert.ok(latest)
    expect(
      occurrences(
        latest.messages.filter(({ role }) => role === 'tool'),
        row(16)
      )
    ).toBe(1)
    expect(body(latest.messages.find((message) => message.role === 'tool' && body(message).includes(row(16)))!)).toContain('Historical tool evidence')
  })
})
