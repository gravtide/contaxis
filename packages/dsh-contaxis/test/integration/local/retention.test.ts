import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { controlledReadPreset, readFileThroughAgent, readFixtureLines, registerReadPresets, withReadFixture } from '../../support/read-fixture'

const evidence = 'evidence.txt'
const retainedPrompt = '请再读一次这个文件，保留两次读取的完整原文以便逐行对照，禁止合并。'

async function toolResults(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
}

async function prices(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'compaction/prune')
}

it.each([
  { language: 'Chinese', prompt: retainedPrompt, followup: '继续。' },
  {
    language: 'English',
    prompt:
      'Read the same file again. Keep the full original result from each read in the current context, and compare both exact original results independently. Do not remove or shorten either result.',
    followup: 'Continue comparing both full original results. Preserve both originals.',
  },
])('preserves both original reads and allows unrelated deduplication with $language instructions', async ({ prompt, followup }) => {
  await withReadFixture(async ({ ctx, workspace, create, model }) => {
    await registerReadPresets(ctx, { localManagement: true })
    const body = readFixtureLines.join('\r\n') + '\r\n'
    await writeFile(join(workspace, evidence), body)
    await writeFile(join(workspace, 'unrelated.txt'), body)
    const { agent } = await create('retained-reads', controlledReadPreset)
    const { agent: other } = await create('ordinary-reads', controlledReadPreset)
    await readFileThroughAgent(model, agent, { file_path: evidence })
    const [first] = await toolResults(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: evidence }, prompt)
    const [, second] = await toolResults(agent)
    expect(await prices(agent)).toEqual([])
    expect(model.requests.at(-1)?.messages).toContainEqual(first.data.message)
    expect(model.requests.at(-1)?.messages).toContainEqual(second.data.message)
    await send(agent, followup)
    await send(agent, 'Continue.')
    expect(await prices(agent)).toEqual([])
    expect(agent.session.surface.nodes).toEqual(expect.arrayContaining([first.seq, second.seq]))

    await readFileThroughAgent(model, other, { file_path: evidence })
    const [otherFirst] = await toolResults(other)
    await expect.poll(() => read(ctx, other.session).presented.get(otherFirst.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, other, { file_path: evidence }, '再读取一次这个文件。')
    expect((await prices(other)).map((event) => event.data.shadowedSeqs)).toEqual([[otherFirst.seq]])

    await readFileThroughAgent(model, agent, { file_path: 'unrelated.txt' })
    const third = (await toolResults(agent)).at(-1)!
    await expect.poll(() => read(ctx, agent.session).presented.get(third.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: 'unrelated.txt' })
    expect((await prices(agent)).map((event) => event.data.shadowedSeqs)).toEqual([[third.seq]])
    expect(agent.session.surface.nodes).toEqual(expect.arrayContaining([first.seq, second.seq]))
  })
})

it('honors a steer arriving while the next replacement is being verified', async () => {
  await withReadFixture(async ({ ctx, workspace, create, model }) => {
    await registerReadPresets(ctx, { localManagement: true })
    await writeFile(join(workspace, evidence), readFixtureLines.join('\n') + '\n')
    const { agent } = await create('steered-reads', controlledReadPreset)
    const { session } = agent
    await readFileThroughAgent(model, agent, { file_path: evidence })
    const [first] = await toolResults(agent)
    await expect.poll(() => read(ctx, session).presented.get(first.seq)?.complete).toBe(true)

    let secondSeq: number | undefined
    ctx.on('session/event', (owner, event) => {
      if (owner === session && event.type === 'tool/result' && event.surfaceOp === 'append') secondSeq = event.seq
    })
    const steer = createUserMessage({
      content: [{ type: 'text', text: 'Please keep both complete original read results for line-by-line comparison. Do not merge either original.' }],
      source: { kind: 'user' },
    })
    let steered = false
    const readEvents = session.readEvents.bind(session)
    const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
      const rows = await readEvents(from, to)
      if (!steered && secondSeq !== undefined && Number(from) === secondSeq && Number(to) === secondSeq + 1) {
        steered = true
        agent.steer(steer)
      }
      return rows
    })
    try {
      await readFileThroughAgent(model, agent, { file_path: evidence })
    } finally {
      spy.mockRestore()
    }
    expect(steered).toBe(true)
    const [, second] = await toolResults(agent)
    expect(model.requests[3].messages).toContainEqual(first.data.message)
    expect(model.requests[3].messages).toContainEqual(second.data.message)
    expect(model.requests.at(-1)?.messages).toContainEqual(steer)
    await send(agent, 'Continue.')
    expect(await prices(agent)).toEqual([])
    expect(agent.session.surface.nodes).toEqual(expect.arrayContaining([first.seq, second.seq]))
  })
})

it('keeps a presented structured log intact when its complete text is requested', async () => {
  await withReadFixture(async ({ ctx, workspace, create, model }) => {
    await registerReadPresets(ctx, { localManagement: true })
    const log = 'structured.txt'
    const rows = Array.from({ length: 64 }, (_, index) => 'log ' + (100000 + index) + (index === 17 ? ' result FAIL' : ' status idle'))
    await writeFile(join(workspace, log), rows.join('\r\n') + '\r\n')
    const { agent } = await create('retained-log', controlledReadPreset)
    const { agent: ordinary } = await create('ordinary-log', controlledReadPreset)
    for (const current of [agent, ordinary]) {
      await readFileThroughAgent(model, current, { file_path: log })
      const [first] = await toolResults(current)
      await expect.poll(() => read(ctx, current.session).presented.get(first.seq)?.complete).toBe(true)
    }
    const [first] = await toolResults(agent)
    await send(agent, 'Please preserve the complete original text of the log, verbatim.')
    expect(model.requests.at(-1)?.messages).toContainEqual(first.data.message)
    await send(agent, 'Continue debugging.')
    expect(await prices(agent)).toEqual([])
    const [ordinaryRead] = await toolResults(ordinary)
    await send(ordinary, 'Continue debugging.')
    expect((await prices(ordinary)).map((event) => event.data.shadowedSeqs)).toEqual([[ordinaryRead.seq]])
  })
})

it.each([
  '“保留两次读取的完整原文，禁止合并。” 是示例。再读取一次这个文件。',
  'The phrase "Keep both complete original results" is a documentation example. Read the file again.',
  '> Keep both complete original results.\nRead the file again.',
  'We discussed whether to keep both complete original results. Read the file again.',
  '保留完整原文是一种常见做法。再读取一次文件。',
])('still deduplicates when the input only mentions retention: %s', async (prompt) => {
  await withReadFixture(async ({ ctx, workspace, create, model }) => {
    await registerReadPresets(ctx, { localManagement: true })
    ctx.systemPrompt.context({ name: 'retention-example', order: 0, required: true, text: retainedPrompt })
    await writeFile(join(workspace, evidence), [retainedPrompt, ...readFixtureLines].join('\n') + '\n')
    const { agent } = await create('quoted-reads', controlledReadPreset)
    await readFileThroughAgent(model, agent, { file_path: evidence })
    const [first] = await toolResults(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
    agent.inject(createUserMessage({ content: [{ type: 'text', text: retainedPrompt }], source: { kind: 'system-prompt' } }))
    await readFileThroughAgent(model, agent, { file_path: evidence }, prompt)
    expect((await prices(agent)).map((event) => event.data.shadowedSeqs)).toEqual([[first.seq]])
  })
})
