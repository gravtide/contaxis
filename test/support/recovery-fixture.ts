import assert from 'node:assert/strict'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { type DshFixture, send } from './dsh-fixture.ts'

export const recordFile = 'record.txt'
const recordLine = (line: number, version: number) => 'log ' + String(version + line).padStart(4, '0') + (line === 32 ? ' result FAIL' : ' status idle')
export const row = (line: number, version = 0) => line + ': ' + recordLine(line, version)
export const record = (version = 0) => Array.from({ length: 64 }, (_, index) => recordLine(index + 1, version)).join('\r\n') + '\r\n'

export const query = (line: number | string, file = recordFile) => '首次读取 ' + file + ' 的第 ' + line + ' 行原文是什么？'
export const paraphrase = (line: number, file = recordFile) => 'Quote line ' + line + ' verbatim from the first read of ' + file + '.'

type Message = GenerateOptions['messages'][number]
type ReadResult = SessionEvent<'tool/result'>
type Model = DshFixture['model']

export const body = (message: Pick<Message, 'content'>) => message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')

export function occurrences(messages: readonly Pick<Message, 'content'>[], text: string) {
  return messages.reduce((count, message) => count + body(message).split(text).length - 1, 0)
}

export async function ordinaryTurn(model: Model, agent: Agent, prompt: string) {
  const start = model.requests.length
  await send(agent, prompt)
  const requests = model.requests.slice(start)
  assert.equal(requests.length, 1, 'Expected exactly one main request for ' + prompt)
  const [request] = requests
  assert.equal(request.purpose, undefined, 'Unexpected auxiliary model call')
  assert.equal(request.outcome, 'answer')
  const input = request.messages.filter((message) => message.role === 'user').at(-1)
  assert.ok(input && body(input) === prompt, 'Expected the current user input in the adapter request')
  return request
}

export async function toolResults(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
}

export async function originalRead(model: Model, agent: Agent, file = recordFile) {
  const start = agent.session.seq
  const requests = model.requests.length
  model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: file } } })
  await send(agent, '读取 ' + file + '。')
  const result = (await agent.session.readEvents(start)).find((event): event is ReadResult => event.type === 'tool/result' && event.surfaceOp === 'append')
  assert.ok(result && result.data.message.isError === false, 'Official read failed: ' + file)
  assert.deepEqual(
    model.requests.slice(requests).map(({ purpose, outcome }) => [purpose, outcome]),
    [
      [undefined, 'tool'],
      [undefined, 'answer'],
    ]
  )
  pairedRead(model.requests.at(-1)!.messages, result, file)
  return result
}

export function pairedRead(messages: readonly Message[], source: ReadResult, file = recordFile) {
  const original = source.data.message
  const matching = messages.filter(({ id }) => id === original.id)
  assert.equal(matching.length, 1, 'Expected one result at the original message position #' + source.seq)
  const [result] = matching
  assert.ok(result.role === 'tool', 'Expected the original tool role')
  assert.equal(result.toolCallId, original.toolCallId)
  const calls = messages
    .slice(0, messages.indexOf(result))
    .flatMap((message) => (message.role === 'assistant' ? message.content.filter((part) => part.type === 'tool-call' && part.id === original.toolCallId) : []))
  assert.equal(calls.length, 1, 'Expected one preceding assistant call paired with the original tool result')
  const [call] = calls
  assert.ok(call.type === 'tool-call')
  assert.equal(call.name, 'read')
  assert.deepEqual(JSON.parse(call.arguments), { file_path: file })
  return result
}

export function assertRows(messages: readonly Message[], result: Pick<Message, 'content'>, lines: readonly number[], version = 0) {
  for (const line of lines) {
    const text = row(line, version)
    assert.equal(occurrences([result], text), 1, 'Missing or repeated original row ' + text)
    assert.equal(occurrences(messages, text), 1, 'Expected a single copy in the adapter input of ' + text)
  }
}

export function assertExcerpt(messages: readonly Message[], source: ReadResult, file = recordFile, version = 0) {
  const result = pairedRead(messages, source, file)
  assert.match(body(result), /omitted/u)
  assertRows(messages, result, [32], version)
  assert.equal(occurrences(messages, row(16, version)), 0, 'The fixture must establish the line 16 gap before asking')
}

export function lineSpan(source: ReadResult, line: number) {
  const block = source.data.message.content[0]
  assert.ok(block?.type === 'text')
  const text = row(line)
  const index = block.text.indexOf(text)
  assert.ok(index !== -1)
  const start = Array.from(block.text.slice(0, index)).length
  return { start, end: start + Array.from(text).length }
}
