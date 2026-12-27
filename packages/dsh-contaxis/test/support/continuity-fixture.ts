import assert from 'node:assert/strict'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import { type DshFixture, send } from './dsh-fixture.ts'
import { assertRows, body, recordFile } from './recovery-fixture.ts'

export const askForBasis = '请让我选择验收依据。'
export const basisQuestion = '用哪一项作为验收依据？'
export const followAcceptance = '按刚才确认的方案继续验收。'
export const resumeAcceptance = 'Continue the acceptance review using the basis we just confirmed.'
export const interruption = '临时插问，纸张尺寸是多少？'
export const readBasis = (line: number, file = recordFile) => '首次读取 ' + file + ' 的第 ' + line + ' 行'
export const declareBasis = (line: number, file = recordFile) => '验收依据采用' + readBasis(line, file) + '。'
export const correctBasis = (before: string, after: string) => '更正：把我之前的要求“' + before + '”改为“' + after + '”。'
export const revokeBasis = (before: string) => '撤销我之前的要求“' + before + '”。'

export function choices(id: string, labels: readonly string[], question = basisQuestion) {
  return { id, question, options: labels.map((label) => ({ label })) }
}

export function choiceAnswer(id: string, ...selected: string[]): AskUserQuestionAnswer {
  return { answers: [{ id, selected }] }
}

type Request = DshFixture['model']['requests'][number]

/** The scripted model can use only the address it actually received in a checkpoint. */
export async function recallCheckpointRow(model: DshFixture['model'], agent: Agent, observed: Request, sourceSeq: number) {
  const excerpt = observed.messages
    .filter(({ source }) => source?.kind === 'compact-checkpoint')
    .map(body)
    .join('\n')
  const spans = [...excerpt.matchAll(/^Tool #(\d+)\/(\d+) \(read\): [^\n]*line 32 needs review \[(\d+),(\d+)\)/gmu)]
  const match = spans.find(([, seq]) => Number(seq) === sourceSeq)
  assert.ok(match, 'The adapter checkpoint must expose the failure row address')
  const [seq, block, start, end] = match.slice(1).map(Number)
  const args = { seq, block, start, end }
  const name = 'contaxis_recall'
  const callId = 'checkpoint-failure-row'
  const before = model.requests.length
  model.enqueue(agent, { outcome: 'tool', tool: { name, callId, arguments: args } })
  await send(agent, '请核对交接中可定位的失败行。')
  const requests = model.requests.slice(before)
  assert.deepEqual(
    requests.map(({ purpose, outcome }) => [purpose, outcome]),
    [
      [undefined, 'tool'],
      [undefined, 'answer'],
    ]
  )
  const [opening, continuation] = requests
  assert.ok(opening.toolNames.includes(name))
  const { messages } = continuation
  const result = messages.find((message) => message.role === 'tool' && message.toolCallId === callId)
  assert.ok(result?.role === 'tool' && result.isError === false)
  const calls = messages.slice(0, messages.indexOf(result)).flatMap((message) => (message.role === 'assistant' ? message.content : []))
  const call = calls.find((part) => part.type === 'tool-call' && part.id === callId)
  assert.ok(call?.type === 'tool-call')
  assert.equal(call.name, name)
  assert.deepEqual(JSON.parse(call.arguments), args)
  assertRows(messages, result, [32])
  return { opening, continuation, args }
}
