import assert from 'node:assert/strict'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { applyEvent, initSnapshot, reconcileStructuralSnapshot } from '../../../src/session/projection'
import { loadContaxis, managedDefinition } from '../../support/contaxis-fixture'
import { withDshFixture } from '../../support/dsh-fixture'
import { appendOffload, installImageOffloadProjection, sendImage } from '../../support/offload-fixture'

it('keeps the shared view strict and exposes a verified view for a faithful host projection', async () => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    installImageOffloadProjection(ctx)
    const { agent } = await create('offload-view')
    const session = agent.session
    const image = await sendImage(agent, '请看这张图')
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 0 })

    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    const derived = session.deriveMessages().find((message) => message.id === image.data.id)
    assert.ok(derived)
    expect(derived.content.map((block) => block.type)).toEqual(['text', 'image'])
    expect(derived.content[0]).toEqual({ type: 'text', text: '请看这张图' })
    expect(derived.content[1]).toMatchObject({ type: 'image', offloaded: true })

    expect(ctx.contaxisHost.read(session).snapshot).toMatchObject({ uncertain: true, offloads: 1 })
    const snapshot = ctx.contaxisHost.readProjected(session).snapshot
    assert.ok(snapshot)
    expect(snapshot).toMatchObject({ uncertain: false, offloads: 1, replacements: 0 })
    expect(snapshot.visible.map(({ seq }) => seq)).toEqual([...session.surface.nodes])
    expect(snapshot.visible.find(({ seq }) => seq === image.seq)).toMatchObject({ role: 'user', images: 1, offloaded: [0], messageId: image.data.id })
  })
})

it('rejects a host projection that leaves the derived message identical after a durable offload event', async () => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    installImageOffloadProjection(ctx, 'empty')
    const { agent } = await create('offload-empty')
    const session = agent.session
    const image = await sendImage(agent, '空投影宿主的图片')
    const original = session.deriveMessages().find((message) => message.id === image.data.id)
    assert.ok(original)

    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    expect(session.deriveMessages().find((message) => message.id === image.data.id)).toEqual(original)
    expect(ctx.contaxisHost.read(session).snapshot).toMatchObject({ uncertain: true })
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: true })
  })
})

it('rejects a durable offload payload the host projection would refuse before it reaches the log', async () => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    installImageOffloadProjection(ctx)
    const { agent } = await create('offload-host-refusal')
    const session = agent.session
    const image = await sendImage(agent, '只有一张图')
    expect(() => appendOffload(session, [{ seq: image.seq, imageIndexes: [1] }])).toThrow()
    expect(() =>
      appendOffload(session, [
        { seq: image.seq, imageIndexes: [0] },
        { seq: image.seq, imageIndexes: [0] },
      ])
    ).toThrow()
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 0 })
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 0 })
  })
})

it('rebuilds the verified view from the full log when the session reopens and the state version changed', async () => {
  await withDshFixture(async ({ ctx, create, resume }) => {
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    installImageOffloadProjection(ctx)
    const created = await create('offload-reopen')
    const { agent } = created
    const session = agent.session
    const image = await sendImage(agent, '重开后的图片')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(ctx.sessionProjections.snapshot(session).meta['contaxis/session']).toMatchObject({ stateVersion: 2 })
    const before = ctx.contaxisHost.readProjected(session).snapshot
    const derived = session.deriveMessages()
    assert.ok(before)

    await ctx.sessions.flush(session)
    await created.dispose()
    const reopened = (await resume(session.id)).agent.session
    expect(reopened).not.toBe(session)
    expect(reopened.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
    expect(reopened.deriveMessages()).toEqual(derived)
    expect(ctx.contaxisHost.read(reopened).snapshot).toMatchObject({ uncertain: true })
    const after = ctx.contaxisHost.readProjected(reopened).snapshot
    assert.ok(after)
    expect(after).toEqual(before)
    expect(after.visible.map(({ seq }) => seq)).toEqual([...reopened.surface.nodes])

    const events = await reopened.readEvents(SessionLogOffset(0), reopened.seq)
    const folded = events.reduce(applyEvent, initSnapshot(reopened.header, reopened.inheritedEventCount))
    expect(folded).toEqual(after)
    expect(reconcileStructuralSnapshot(folded, reopened)).toBe(folded)
  })
})
