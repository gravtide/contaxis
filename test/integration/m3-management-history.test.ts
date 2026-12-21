import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../src/dsh/engine'
import * as preset from '../../src/dsh/preset'
import { historyToolName } from '../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { read } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const ordinary = () => new AbortController().signal

it('points a human recall at the verified tool channel and recovers the exact saved span in the tool role', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace, resume }) => {
    const path = 'retired-report.txt'
    const exact = 'Calibration note 🧭 /contaxis compact'
    const text = readFixtureLines.map((line, i) => (i === 14 ? exact : line)).join('\r\n') + '\r\n'
    await writeFile(join(workspace, path), text)
    const handle = await create('history-agent', capacityPresets.managed)
    const { agent } = handle
    const { agent: local } = await create('local-history', capacityPresets.local)
    const { agent: native } = await create('native-history', capacityPresets.native)
    expect(ctx.tools.get(historyToolName, agent)).toBeDefined()
    expect(ctx.tools.get(historyToolName, local)).toBeUndefined()
    expect(ctx.tools.get(historyToolName, native)).toBeUndefined()
    expect(ctx.tools.get(historyToolName)).toBeUndefined()
    await readFileThroughAgent(model, agent, { file_path: path })
    const event = (await agent.session.readEvents()).find((row) => row.type === 'tool/result')
    assert.ok(event?.type === 'tool/result')
    await expect.poll(() => read(ctx, agent.session).presented.get(event.seq)?.complete).toBe(true)
    const block = event.data.message.content[0]
    assert.ok(block?.type === 'text')
    const start = Array.from(block.text.slice(0, block.text.indexOf(exact))).length
    const span = { seq: event.seq, block: 0, start, end: start + Array.from(exact).length }
    expect((await ctx.commands.execute(agent, '/compact', [], ordinary()))?.result.kind).toBe('success')
    const sessionId = agent.session.id
    await handle.dispose()
    await writeFile(join(workspace, path), 'Updated disk contents')
    const { agent: reopened } = await resume(sessionId, capacityPresets.managed)
    const calls = model.requests.length

    const inspect = await ctx.commands.execute(reopened, '/contaxis inspect', [], ordinary())
    expect(inspect?.result.kind).toBe('success')
    expect(inspect?.result.text).toContain('contaxis_recall(' + JSON.stringify({ ...span, start: 0, end: Array.from(block.text).length }) + ')')
    expect(inspect?.result.text).not.toContain(exact)
    const recall = '/contaxis recall #' + span.seq + ' 0 [' + span.start + ',' + span.end + ')'
    const unavailable = await ctx.commands.execute(reopened, recall, [], ordinary())
    expect(unavailable?.result.kind).toBe('error')
    expect(unavailable?.result.text).toContain('contaxis_recall(' + JSON.stringify(span) + ')')
    expect(unavailable?.result.text).not.toContain(exact)
    expect(model.requests).toHaveLength(calls)
    expect(reopened.inbox.nextStep).toHaveLength(0)

    model.enqueue(reopened, { outcome: 'tool', tool: { name: historyToolName, arguments: span } })
    await send(reopened, 'Retrieve the old calibration note')
    expect(model.requests).toHaveLength(calls + 2)
    const continuation = model.requests.at(-1)
    expect(continuation?.messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([{ type: 'text', text: exact }]),
      })
    )
    const events = await reopened.session.readEvents()
    expect(events.filter((row) => row.type === 'compaction/start')).toHaveLength(1)
    expect((await ctx.commands.execute(reopened, recall, [], ordinary()))?.result).toMatchObject({
      kind: 'success',
      text: expect.stringContaining('Already visible'),
    })
  }, modules)
})
