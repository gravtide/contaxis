import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { capacityPresets } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { askForBasis, choices, followAcceptance, readBasis } from '../../support/continuity-fixture'
import { send } from '../../support/dsh-fixture'
import { withQuestionFixture, type QuestionFixture } from '../../support/question-fixture'
import { ordinaryTurn, originalRead, record } from '../../support/recovery-fixture'

async function readFile(fixture: QuestionFixture, agent: Agent, file: string, text: string) {
  const path = join(fixture.workspace, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  const result = await originalRead(fixture.model, agent, file)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return result
}

const inventory = 'The on-site inventory and packing slip show the same serial number and no visible damage to the packing sleeves. '
const paper = 'Use the paper mockup'
const stamp = 'Inspect the carton stamp'
const primary = '2024/windows/orbit.log'
const secondary = '2024/linux/orbit.log'

it.each(['no read addresses', 'two recorded addresses', 'a basename shared by two recorded paths', 'only an unmatched address'] as const)(
  'admits pressure compaction for an official pending choice with %s',
  async (scenario) => {
    await withQuestionFixture(async (fixture) => {
      const { ctx, model, questions, create } = fixture
      const { agent } = await create('b2-dependency-guard', capacityPresets.managed)
      const archive = await readFile(fixture, agent, 'rack-inventory.txt', (inventory.repeat(4).trimEnd() + '\r\n').repeat(64))
      const first = await readFile(fixture, agent, primary, record())
      const hasTwoReads = scenario === 'two recorded addresses' || scenario === 'a basename shared by two recorded paths'
      const second = hasTwoReads ? await readFile(fixture, agent, secondary, record(9000)) : undefined
      const options = {
        'no read addresses': paper,
        'two recorded addresses': `${readBasis(16, primary)}、${readBasis(18, secondary)}`,
        'a basename shared by two recorded paths': readBasis(16, 'orbit.log'),
        'only an unmatched address': readBasis(16, 'missing.log'),
      }
      const labels = [options[scenario], stamp]
      const question = choices('verification-material', labels)
      const callId = await questions.ask(agent, [question], 'defer', { prompt: askForBasis })
      expect(questions.state(agent).active).toMatchObject([{ callId, state: 'continued' }])

      const window = 3500
      expect(model.requests.at(-1)?.estimatedInputTokens).toBeGreaterThan(window)
      const from = agent.session.seq
      model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
      const request = await ordinaryTurn(model, agent, 'Summarize the shipping sleeve dimensions.')
      expect(request.estimatedInputTokens).toBeLessThanOrEqual(window)
      const checkpoint = (await agent.session.readEvents(from)).find((event) => event.type === 'compaction/summary')
      expect(checkpoint?.data.shadowedSeqs).toContain(archive.seq)
      expect(checkpoint?.data.llmStreamCall).toBeUndefined()
      if (second) {
        expect(request.messages.some(({ id }) => id === first.data.message.id)).toBe(true)
        expect(request.messages.some(({ id }) => id === second.data.message.id)).toBe(true)
      }

      model.setRoute('fixture', { contextWindow: 100_000 })
      expect(questions.state(agent).active).toMatchObject([{ callId, state: 'continued' }])
      await ordinaryTurn(model, agent, followAcceptance)
      const inspection = await ctx.commands.execute(agent, '/contaxis inspect', [], new AbortController().signal)
      expect(inspection?.result.text).toContain('The current verification basis needs confirmation.')
    })
  }
)

it.each(['an unbounded address', 'a failed first attempt'] as const)('holds exits while an official pending option points to %s', async (scenario) => {
  await withQuestionFixture(async (fixture) => {
    const { ctx, model, questions, create } = fixture
    const { agent } = await create('b2-unbounded-read-guard', capacityPresets.managed)
    await readFile(fixture, agent, 'rack-inventory.txt', (inventory.repeat(4).trimEnd() + '\r\n').repeat(64))
    await readFile(fixture, agent, primary, record())
    const missing = 'missing.log'
    if (scenario === 'a failed first attempt') {
      const start = agent.session.seq
      model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: missing } } })
      await send(agent, 'Check the missing inventory file.')
      const result = (await agent.session.readEvents(start)).find(
        (event): event is SessionEvent<'tool/result'> => event.type === 'tool/result' && event.surfaceOp === 'append'
      )
      expect(result?.data.message.isError).toBe(true)
    }
    const address = scenario === 'an unbounded address' ? 'Use a line from the first read of the maintenance log' : readBasis(16, missing)
    const question = choices('verification-material', [address, stamp])
    const callId = await questions.ask(agent, [question], 'defer', { prompt: askForBasis })
    const before = model.requests.length
    const from = agent.session.seq
    model.setRoute('fixture', { contextWindow: 3500, maxInputTokens: 3500 })
    await send(agent, 'Summarize the shipping sleeve dimensions.')
    expect(model.requests).toHaveLength(before)
    expect((await agent.session.readEvents(from)).some(({ type }) => type === 'compaction/summary')).toBe(false)
    expect(questions.state(agent).active).toMatchObject([{ callId, state: 'continued' }])
    const status = await ctx.commands.execute(agent, '/contaxis status', [], new AbortController().signal)
    expect(status?.result.text).toContain('no safe reduction is available')
  })
})
