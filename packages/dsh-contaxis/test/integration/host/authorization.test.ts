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
    const managedNames = ctx.commands.list(managed).map(({ name }) => name)
    const unmanagedNames = ctx.commands.list(unmanaged).map(({ name }) => name)
    expect(managedNames).toEqual(expect.arrayContaining(['ctx', 'probe']))
    expect(managedNames).not.toContain('recall')
    expect(unmanagedNames).not.toContain('ctx')
    expect(unmanagedNames).not.toContain('probe')
    expect(ctx.commands.find(managed, 'ctx')?.input).toBeUndefined()
    expect(ctx.commands.find(managed, 'ctx')?.recordInput).toBe(false)
    expect(ctx.commands.find(managed, 'probe')?.recordInput).toBe(false)
    expect(ctx.commands.find(unmanaged, 'ctx')).toBeUndefined()
    expect(await ctx.commands.execute(unmanaged, '/ctx', [], signal)).toBeUndefined()
    expect(await ctx.commands.execute(unmanaged, '/probe', [], signal)).toBeUndefined()

    await readCommands(ctx, managed)
    expect(model.requests).toHaveLength(0)
    const managedBoundary = managed.session.seq

    const userText = '/ctx'
    const toolText = '/probe'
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
    const result = await ctx.commands.execute(managed, '/ctx extra', [], signal)
    expect(result?.result).toMatchObject({ kind: 'error', text: 'Contaxis: /ctx does not take arguments.' })
    expect((await session.readEvents(boundary, session.seq)).map((event) => event.type)).toEqual(['command/run', 'command/done'])
    expect(session.deriveMessages()).toEqual(messages)
    expect(model.requests).toHaveLength(2)
  })
})
