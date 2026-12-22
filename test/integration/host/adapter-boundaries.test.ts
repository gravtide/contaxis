import assert from 'node:assert/strict'
import { expect, it } from 'vitest'
import { readSessionSourceSpan } from '../../../src/session/session-log'
import { loadContaxis, managedDefinition, read, readCommands } from '../../support/contaxis-fixture'
import { registerReadTool, send, withDshFixture } from '../../support/dsh-fixture'

it('keeps tool updates out of provider presentation when the model omits toolUpdate', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    const { agent } = await create('tool-update')
    const { session } = agent

    await send(agent, 'Start before registering the tool')
    registerReadTool(ctx, 'Synthetic tool output')
    const prompt = 'Read 🧭 after registering the tool'
    await send(agent, prompt)

    expect(model.requests).toHaveLength(2)
    const [first, second] = model.requests
    expect(first.toolNames).not.toContain('fixture_read')
    expect(second.toolNames).toContain('fixture_read')
    expect(second.messages.some(({ role }) => role === 'developer')).toBe(false)

    const log = await session.readEvents()
    const update = log.find((event) => event.type === 'developer/message')
    assert.ok(update)
    expect(update.data.message.content).toContainEqual({ type: 'tool-addition', toolName: 'fixture_read' })
    expect(session.surface.nodes).toContain(update.seq)
    const view = read(ctx, session)
    expect(view.snapshot.visible).toContainEqual(expect.objectContaining({ seq: update.seq, role: 'developer', empty: false }))

    const user = log.filter((event) => event.type === 'user/message').at(-1)
    assert.ok(user)
    expect(second.messages).toContainEqual(user.data)
    await expect.poll(() => read(ctx, session).presented.get(user.seq)?.complete).toBe(true)
    const { inspect } = await readCommands(ctx, agent)
    const userRow = inspect.split('\n').find((line) => line.startsWith('#' + user.seq + ' user'))
    const updateRow = inspect.split('\n').find((line) => line.startsWith('#' + update.seq + ' developer'))
    expect(userRow).toContain('presented via reply')
    assert.ok(updateRow)
    expect.soft(updateRow).not.toContain('presented via reply')

    const { presented } = read(ctx, session)
    expect.soft(presented.has(update.seq)).toBe(false)
    const span = { seq: user.seq, block: 0, start: 0, end: Array.from(prompt).length }
    expect(presented.get(user.seq)?.original).toEqual([expect.objectContaining({ span })])
    await expect(readSessionSourceSpan(session, { session: view.snapshot.key, span })).resolves.toBe(prompt)
    expect(model.requests).toHaveLength(2)
  })
})

it.each([
  { outcome: 'answer-without-finish', turnEnd: 'completed', finish: [], content: [{ type: 'text', text: 'Fixture answer' }] },
  { outcome: 'empty-max-tokens', turnEnd: 'max-tokens', finish: ['max-tokens'], content: [] },
] as const)('counts a committed assistant message as returned for $outcome', async ({ outcome, turnEnd, finish, content }) => {
  await withDshFixture(async ({ ctx, create, model }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    const { agent } = await create(outcome)
    const { session } = agent
    model.enqueue(agent, { outcome })
    await send(agent, 'Exercise the stream termination')

    expect(model.requests.map((request) => request.outcome)).toEqual([outcome])
    const log = await session.readEvents()
    const replies = log.filter((event) => event.type === 'assistant/message')
    expect(replies).toHaveLength(1)
    const [reply] = replies
    expect(reply.data.interrupted).toBeUndefined()
    expect(reply.data.message.content).toEqual(content)
    expect(reply.data.stream.flatMap((record) => (record.type === 'chunk' && record.chunk.type === 'finish' ? [record.chunk.reason.kind] : []))).toEqual(finish)
    expect(log.filter((event) => event.type === 'assistant/attempt')).toEqual([])
    expect(log.find((event) => event.type === 'turn/end')?.data.reason.kind).toBe(turnEnd)

    expect(read(ctx, session)).toMatchObject({
      requests: 1,
      attempts: 1,
      returned: 1,
      failed: 0,
      cancelled: 0,
      unknown: 0,
      latest: { turn: 1, step: 1, attempt: 1, outcome: 'returned' },
    })
  })
})
