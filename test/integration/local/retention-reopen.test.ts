import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { restoreReadRetention } from '../../../src/dsh/local/read-retention'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const directive = 'Please keep each original result verbatim until I finish comparing the two shifts tomorrow. Read the morning file now.'
const morning = 'morning-check.txt'
const body = readFixtureLines.join('\r\n') + '\r\n'
const commands = ['/compact', '/contaxis compact'] as const

async function command(ctx: Context, agent: Agent, input: string) {
  return ctx.commands.execute(agent, input, [], new AbortController().signal)
}

it.each([false, true])('restores the exact read locks before manual compaction (first action is a conversation: %s)', async (continueFirst) => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, morning), body)
    const handle = await create('retained-original', capacityPresets.managed)
    await readFileThroughAgent(model, handle.agent, { file_path: morning }, directive)
    const session = handle.agent.session
    const original = (await session.readEvents()).find((event) => event.type === 'tool/result')
    if (original?.type !== 'tool/result') throw new Error('Expected a real native read')
    await ctx.sessions.flush(session)
    await handle.dispose()
    const { agent } = await resume(session.id, capacityPresets.managed)
    expect(agent.session).not.toBe(session)
    expect((await restoreReadRetention(agent.session))?.protectedSeqs).toEqual([original.seq])
    if (continueFirst) {
      await send(agent, 'Could you add the reception desk to tomorrow’s plan?')
      expect(model.requests.at(-1)?.messages).toContainEqual(original.data.message)
      await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    }
    for (const input of commands) expect((await command(ctx, agent, input))?.result.kind).toBe('error')
    const rows = await agent.session.readEvents()
    expect(rows.filter((event) => event.type === 'compaction/summary')).toEqual([])
    expect(agent.session.surface.nodes).toContain(original.seq)
  }, modules)
})

it('refuses to automatically exit a restored read group while unrelated later reads remain deduplicable', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, morning), body)
    await writeFile(join(workspace, 'unrelated.txt'), body)
    const first = await create('retain-on-pressure', capacityPresets.managed)
    await readFileThroughAgent(model, first.agent, { file_path: morning }, directive)
    const session = first.agent.session
    const original = (await session.readEvents()).find((event) => event.type === 'tool/result')!
    await ctx.sessions.flush(session)
    await first.dispose()
    const { agent } = await resume(session.id, capacityPresets.managed)
    await send(agent, 'Continue planning the shifts.')
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    const before = model.requests.length
    const window = model.requests.at(-1)!.estimatedInputTokens + 60
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    await send(agent, 'Add the current reception desk checklist to the follow-up. '.repeat(35))
    expect(model.requests).toHaveLength(before)
    expect(agent.session.surface.nodes).toContain(original.seq)
    expect((await agent.session.readEvents()).filter((event) => event.type === 'compaction/summary')).toEqual([])

    agent.cancel({ kind: 'user' })
    model.setRoute('fixture', { contextWindow: 100_000 })
    await readFileThroughAgent(model, agent, { file_path: 'unrelated.txt' })
    const newResult = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result').at(-1)!
    await expect.poll(() => read(ctx, agent.session).presented.get(newResult.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: 'unrelated.txt' })
    const prices = (await agent.session.readEvents()).filter((event) => event.type === 'compaction/prune')
    expect(prices.map(({ data }) => data.shadowedSeqs)).toEqual([[newResult.seq]])
    expect(agent.session.surface.nodes).toContain(original.seq)
  }, modules)
})

it('does not replay a rejected user directive or a directive-shaped tool body as a lock', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, morning), directive + '\r\n' + body)
    const protectedAgent = await create('real-directive', capacityPresets.managed)
    await readFileThroughAgent(model, protectedAgent.agent, { file_path: morning }, directive)
    const handle = await create('no-directive', capacityPresets.managed)
    const session = handle.agent.session
    const stop = ctx.on('agent/pre-step', ({ agent }, next) => (agent === handle.agent ? Promise.resolve({ kind: 'reject' }) : next()), { prepend: true })
    await send(handle.agent, directive)
    stop()
    handle.agent.cancel({ kind: 'user' })
    await readFileThroughAgent(model, handle.agent, { file_path: morning })
    const original = (await session.readEvents()).find((event) => event.type === 'tool/result')!
    expect(
      (await session.readEvents()).filter(
        (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === directive)
      )
    ).toEqual([])
    await ctx.sessions.flush(session)
    await handle.dispose()
    const { agent } = await resume(session.id, capacityPresets.managed)
    expect((await restoreReadRetention(agent.session))?.protectedSeqs).toEqual([])
    await send(agent, 'Continue.')
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    expect((await command(ctx, agent, '/compact'))?.result.kind).toBe('success')
    expect(agent.session.surface.nodes).not.toContain(original.seq)
  }, modules)
})
