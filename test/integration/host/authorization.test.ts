import { expect, it } from 'vitest'
import { loadContaxis, managedDefinition, readCommands } from '../../support/contaxis-fixture'
import { emptyPreset, registerReadTool, send, withDshFixture } from '../../support/dsh-fixture'

it('resolves read commands only in a managed preset and leaves slash text in its original role', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    await ctx.agentPresets.register({ id: emptyPreset, plugins: [] })
    const managed = (await create('managed')).agent
    const unmanaged = (await create('unmanaged', emptyPreset)).agent
    const signal = new AbortController().signal
    expect(ctx.commands.list(managed)).toContainEqual(expect.objectContaining({ name: 'contaxis', input: { hint: 'status | inspect' } }))
    expect(ctx.commands.list(unmanaged)).not.toContainEqual(expect.objectContaining({ name: 'contaxis' }))
    expect(ctx.commands.find(managed, 'contaxis')?.recordInput).toBe(false)
    expect(ctx.commands.find(unmanaged, 'contaxis')).toBeUndefined()
    expect(await ctx.commands.execute(unmanaged, '/contaxis status', [], signal)).toBeUndefined()
    expect(await ctx.commands.execute(unmanaged, '/contaxis inspect', [], signal)).toBeUndefined()

    await readCommands(ctx, managed)
    expect(model.requests).toHaveLength(0)
    const managedBoundary = managed.session.seq

    const userText = '/contaxis status'
    const toolText = '/contaxis inspect'
    registerReadTool(ctx, toolText)
    model.enqueue(managed, { outcome: 'tool' })
    await send(managed, userText)

    expect(model.requests).toHaveLength(2)
    expect(model.requests[0].messages).toContainEqual(expect.objectContaining({ role: 'user', content: [{ type: 'text', text: userText }] }))
    expect(model.requests[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', content: [{ type: 'text', text: toolText }] }))
    for (const agent of [managed, unmanaged]) {
      const events = await agent.session.readEvents(agent === managed ? managedBoundary : undefined)
      expect(events.filter((event) => event.type === 'command/run' || event.type === 'command/done')).toEqual([])
      expect(events.filter((event) => event.type === 'compaction/start' || event.type === 'compaction/prune')).toEqual([])
    }

    const { session } = managed
    const boundary = session.seq
    const messages = session.deriveMessages()
    const result = await ctx.commands.execute(managed, '/contaxis compact', [], signal)
    expect(result?.result.kind).toBe('error')
    expect((await session.readEvents(boundary, session.seq)).map((event) => event.type)).toEqual(['command/run', 'command/done'])
    expect(session.deriveMessages()).toEqual(messages)
    expect(model.requests).toHaveLength(2)
  })
})
