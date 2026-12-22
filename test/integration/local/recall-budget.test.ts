import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { controlledReadPreset, readFileThroughAgent, readFixtureLines, registerReadPresets, withReadFixture } from '../../support/read-fixture'

type Fixture = Parameters<Parameters<typeof withReadFixture>[0]>[0]

async function pruneDuplicate({ ctx, workspace, create, model }: Fixture, id: string) {
  const filePath = 'evidence.txt'
  await registerReadPresets(ctx, { localManagement: true })
  await writeFile(join(workspace, filePath), readFixtureLines.join('\r\n') + '\r\n')
  const handle = await create(id, controlledReadPreset)
  const { agent } = handle
  await readFileThroughAgent(model, agent, { file_path: filePath })
  const original = (await agent.session.readEvents()).find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
  assert.ok(original?.type === 'tool/result' && original.data.message.content[0].type === 'text')
  await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
  await readFileThroughAgent(model, agent, { file_path: filePath })
  await send(agent, 'Settle duplicate')
  const replacement = (await agent.session.readEvents()).find(
    (event) => event.type === 'tool/result' && event.surfaceOp !== 'append' && event.sourceEventSeqs?.includes(original.seq)
  )
  assert.ok(replacement?.type === 'tool/result')
  expect(agent.session.surface.nodes).not.toContain(original.seq)
  const points = Array.from(original.data.message.content[0].text)

  return {
    handle,
    agent,
    original,
    replacement,
    points,
    async recall(start: number, end: number) {
      const result = await ctx.commands.execute(agent, `/contaxis recall #${original.seq} 0 [${start},${end})`, [], new AbortController().signal)
      assert.ok(result)
      return result.result
    },
  }
}

function limitAdapter({ ctx, model }: Fixture, initialWindow: number, defaultMaxTokens = 128) {
  let window = initialWindow
  const sent: { input: GenerateOptions; tokens: number; rejected: boolean }[] = []
  model.resolveModel = async (provider, id) => ({ provider, id, name: id, context: { contextWindow: window }, defaultMaxTokens })
  const stream = model.stream.bind(model)
  model.stream = async function* (input: GenerateOptions): AsyncGenerator<StreamChunk> {
    const tools = input.tools?.length ? Math.ceil(JSON.stringify(input.tools).length / 4) + 4 : 0
    const tokens =
      tools +
      input.messages.reduce((sum, message) => {
        assert.ok(message.id !== undefined)
        return sum + ctx.tokenMeter.estimateMessage(message)
      }, 0)
    const rejected = tokens + (input.maxTokens ?? 0) > window
    sent.push({ input, tokens, rejected })
    if (rejected) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'Fixture request exceeds capacity' } } }
      return
    }
    yield* stream(input)
  }
  return {
    sent,
    setWindow: (value: number) => {
      window = value
    },
  }
}

async function replacements(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
}

it('declines a full historical read under a 2400-token window and leaves later and reopened requests clean', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, resume } = fixture
    const { sent } = limitAdapter(fixture, 2400)
    const { agent, handle, original, replacement, recall, points } = await pruneDuplicate(fixture, 'recall-budget-full')
    expect(sent.every(({ rejected }) => !rejected)).toBe(true)
    const count = sent.length
    const result = await recall(0, points.length)
    expect(result).toMatchObject({ kind: 'error', text: expect.stringMatching(/exceed the model input budget by \d+ estimated tokens.*smaller range/u) })
    expect(result.text).toContain('2272 available after reserving output')
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(sent).toHaveLength(count)

    await send(agent, 'Continue')
    expect(sent).toHaveLength(count + 1)
    expect(sent.at(-1)).toMatchObject({ rejected: false })
    expect(sent.at(-1)?.input.messages.find(({ id }) => id === original.data.message.id)).toEqual(replacement.data.message)
    expect(await replacements(agent)).toEqual([replacement])

    await ctx.sessions.flush(agent.session)
    await handle.dispose()
    const reopened = await resume(agent.id, controlledReadPreset)
    await send(reopened.agent, 'Continue after reopening')
    expect(sent).toHaveLength(count + 2)
    expect(sent.at(-1)).toMatchObject({ rejected: false })
    expect(await replacements(reopened.agent)).toEqual([replacement])
  })
})

it('counts queued ranges in the command budget and allows a smaller retry', async () => {
  await withReadFixture(async (fixture) => {
    const { sent } = limitAdapter(fixture, 2400)
    const { agent, original, recall, points } = await pruneDuplicate(fixture, 'recall-budget-queued')
    const count = sent.length
    await expect(recall(0, 1800)).resolves.toMatchObject({ kind: 'success', text: expect.stringContaining('Queued recall') })
    await expect(recall(1900, 3700)).resolves.toMatchObject({ kind: 'error', text: expect.stringContaining('smaller range') })
    await expect(recall(1900, 1920)).resolves.toMatchObject({ kind: 'success', text: expect.stringContaining('Queued recall') })
    expect(sent).toHaveLength(count)

    await send(agent, 'Use smaller evidence')
    expect(sent).toHaveLength(count + 1)
    const latest = sent.at(-1)
    expect(latest).toMatchObject({ rejected: false })
    const content = latest?.input.messages.find(({ id }) => id === original.data.message.id)?.content
    expect(content).toContainEqual({ type: 'text', text: points.slice(0, 1800).join('') })
    expect(content).toContainEqual({ type: 'text', text: points.slice(1900, 1920).join('') })
    expect(content).not.toContainEqual({ type: 'text', text: points.slice(1900, 3700).join('') })
  })
})

it.each(['route-capacity', 'admitted-input', 'carried-input'] as const)(
  'checks %s again at the write boundary and reports a retryable refusal',
  async (change) => {
    await withReadFixture(async (fixture) => {
      const { ctx, model } = fixture
      const adapter = limitAdapter(fixture, change === 'route-capacity' ? 5000 : 2400)
      const { agent, original, recall, points, replacement } = await pruneDuplicate(fixture, `recall-budget-${change}`)
      const queue = async () => {
        await expect(recall(0, change === 'route-capacity' ? points.length : 2500)).resolves.toMatchObject({
          kind: 'success',
          text: expect.stringContaining('Queued recall'),
        })
      }
      if (change === 'carried-input') {
        const count = adapter.sent.length
        model.enqueue(agent, { outcome: 'answer', beforeReply: queue })
        await send(agent, 'Finish the previous turn')
        expect(adapter.sent).toHaveLength(count + 1)
        expect(await replacements(agent)).toEqual([replacement])
      } else {
        await queue()
      }
      const count = adapter.sent.length
      const recallRun = (await agent.session.readEvents()).filter((event) => event.type === 'command/run').at(-1)
      assert.ok(recallRun?.type === 'command/run')
      if (change === 'route-capacity') {
        adapter.setWindow(2400)
        agent.model.select({ provider: 'fixture', model: 'smaller-window' })
      }
      await send(agent, change === 'route-capacity' ? 'Continue after a route change' : 'ordinary '.repeat(170))
      expect(adapter.sent).toHaveLength(count + 1)
      const actual = adapter.sent.at(-1)
      expect(actual).toMatchObject({ rejected: false })
      expect(actual?.input.messages.find(({ id }) => id === original.data.message.id)).toEqual(replacement.data.message)
      expect(await replacements(agent)).toEqual([replacement])
      const status = await ctx.commands.execute(agent, '/contaxis status', [], new AbortController().signal)
      expect(status?.result.text).toMatch(/Recall blocked: .*Retry with a smaller range/u)
      const recallDone = (await agent.session.readEvents()).filter(
        (event) => event.type === 'command/done' && event.data.commandId === recallRun.data.commandId
      )
      expect(recallDone).toHaveLength(1)
      expect(recallDone[0].data).toMatchObject({ kind: 'success', text: expect.stringContaining('Queued recall') })
      expect(ctx.tokenMeter.measure(agent.session).totalTokens).toBeLessThan(2400)
    })
  }
)

it('keeps the surface unchanged when the selected adapter omits its context window', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, recall, replacement } = await pruneDuplicate(fixture, 'recall-budget-unknown')
    ctx.llm.registerAdapter(
      ['undeclared-window'],
      new (class extends LlmAdapter {
        async resolveModel(provider: string, model: string) {
          return { provider, id: model, name: model }
        }

        stream(input: GenerateOptions) {
          return fixture.model.stream(input)
        }
      })()
    )
    agent.model.select({ provider: 'undeclared-window', model: 'fixture' })
    const requests = model.requests.length
    await expect(recall(0, 32)).resolves.toMatchObject({ kind: 'error', text: expect.stringContaining('budget could not be verified') })
    expect(model.requests).toHaveLength(requests)
    expect(await replacements(agent)).toEqual([replacement])
  })
})
