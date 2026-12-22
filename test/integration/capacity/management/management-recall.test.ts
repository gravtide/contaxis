import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

const composition = { engine: ContaxisEngine, preset }
const signal = () => new AbortController().signal
const wanted = 'Operator memo 🧭 kept in its original tool response'

async function toolResults(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
}

it('queues verified recall under pressure and frees only history unrelated to the recalled tool pair', async () => {
  await withCapacityFixture(async ({ ctx, model, create, workspace }) => {
    const historical = 'previous-run.txt'
    const target = 'operator-memo.txt'
    await writeFile(join(workspace, historical), readFixtureLines.map((line) => line.replace('Fixture record', 'Queue archive record')).join('\n') + '\n')
    await writeFile(join(workspace, target), readFixtureLines.map((line, i) => (i === 31 ? wanted : line)).join('\r\n') + '\r\n')
    const { agent } = await create('recall-pressure', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: historical }, 'Read the previous run')
    const [unrelated] = await toolResults(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(unrelated.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: target }, 'Read the original memo')
    const [, original] = await toolResults(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: target }, 'Read it again')
    const [, , representative, placeholder] = await toolResults(agent)
    assert.ok(placeholder && placeholder.surfaceOp !== 'append')
    expect(agent.session.surface.nodes).toContain(placeholder.seq)
    const block = original.data.message.content[0]
    assert.ok(block?.type === 'text')
    const start = Array.from(block.text.slice(0, block.text.indexOf(wanted))).length
    const end = start + Array.from(wanted).length + 1580
    const excerpt = Array.from(block.text).slice(start, end).join('')
    const baseline = model.requests.at(-1)
    assert.ok(baseline)
    const window = baseline.estimatedInputTokens + 240
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })

    const count = model.requests.length
    const recall = '/contaxis recall #' + original.seq + ' 0 [' + start + ',' + end + ')'
    const accepted = await ctx.commands.execute(agent, recall, [], signal())
    expect(accepted?.result).toMatchObject({ kind: 'success', text: expect.stringContaining('Queued recall') })
    expect(model.requests).toHaveLength(count)
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)

    await send(agent, 'Review the requested excerpt')
    expect(model.requests).toHaveLength(count + 1)
    const delivered = model.requests.at(-1)
    expect(delivered?.outcome).toBe('answer')
    expect(delivered?.estimatedInputTokens).toBeLessThanOrEqual(window)
    expect(delivered?.messages.find(({ id }) => id === original.data.message.id)).toMatchObject({
      role: 'tool',
      content: expect.arrayContaining([{ type: 'text', text: excerpt }]),
    })
    const events = await agent.session.readEvents()
    const adopted = events.filter((event) => event.type === 'compaction/summary')
    expect(adopted).toHaveLength(1)
    expect(adopted[0].data.shadowedSeqs).toContain(unrelated.seq)
    expect(adopted[0].data.shadowedSeqs).not.toContain(placeholder.seq)
    expect(adopted[0].data.shadowedSeqs).not.toContain(representative.seq)
    expect(events.filter((event) => event.type === 'command/done' && event.data.commandId === accepted?.commandId)).toHaveLength(1)
    const before = await toolResults(agent)
    await expect(ctx.commands.execute(agent, recall, [], signal())).resolves.toMatchObject({
      result: { kind: 'success', text: expect.stringContaining('Already visible') },
    })
    expect(await toolResults(agent)).toEqual(before)
  }, composition)
})

it('refuses to defer an over-budget recall when every useful historical cut would cross a locked position', async () => {
  await withCapacityFixture(async ({ ctx, model, create, workspace }) => {
    const file = 'protected-memo.txt'
    await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
    const { agent } = await create('recall-no-safe-cut', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await toolResults(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [, representative, placeholder] = await toolResults(agent)
    assert.ok(placeholder && placeholder.surfaceOp !== 'append')
    const baseline = model.requests.at(-1)
    assert.ok(baseline)
    const window = baseline.estimatedInputTokens + 100
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const count = model.requests.length
    const block = original.data.message.content[0]
    assert.ok(block?.type === 'text')
    const command = '/contaxis recall #' + original.seq + ' 0 [0,' + Array.from(block.text).length + ')'
    const refused = await ctx.commands.execute(agent, command, [], signal())
    expect(refused?.result).toMatchObject({ kind: 'error', text: expect.stringContaining('Retry with a smaller range') })
    const status = await ctx.commands.execute(agent, '/contaxis status', [], signal())
    expect(status?.result.text).toContain('Recall blocked:')
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(model.requests).toHaveLength(count)
    expect(agent.session.surface.nodes).toEqual(expect.arrayContaining([representative.seq, placeholder.seq]))
    const events = await agent.session.readEvents()
    expect(events.some(({ type }) => type === 'compaction/summary')).toBe(false)
    expect(events.filter((event) => event.type === 'command/done' && event.data.commandId === refused?.commandId)).toHaveLength(1)
  }, composition)
})
