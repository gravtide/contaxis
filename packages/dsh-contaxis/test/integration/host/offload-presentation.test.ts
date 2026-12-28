import assert from 'node:assert/strict'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { matchRequest, type VisibleMessage } from '../../../src/dsh/observe/presentation'
import { loadContaxis, managedDefinition, read } from '../../support/contaxis-fixture'
import { send, withDshFixture } from '../../support/dsh-fixture'
import { appendOffload, imageContent, installImageOffloadProjection } from '../../support/offload-fixture'

async function offloadedImageSession(fixture: Parameters<Parameters<typeof withDshFixture>[0]>[0], id: string, text: string) {
  await loadContaxis(fixture.ctx)
  await fixture.ctx.agentPresets.register(managedDefinition)
  installImageOffloadProjection(fixture.ctx)
  const created = await fixture.create(id)
  const session = created.agent.session
  await send(created.agent, '开场文本')
  const image = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent(text) }), { surfaceOp: 'append' })
  appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
  return { created, agent: created.agent, session, image }
}

it('records original text spans and no completeness for an offloaded image request', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, session, image } = await offloadedImageSession(fixture, 'offload-present', '附图提问')
    const before = read(ctx, session)
    expect(before.presented.has(image.seq)).toBe(false)
    await send(agent, '继续文本')

    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    const view = read(ctx, session)
    expect(view.snapshot).toMatchObject({ uncertain: true })
    expect(view).toMatchObject({ requests: before.requests + 1, returned: before.returned + 1, failed: 0, cancelled: 0 })
    expect(view.latest).toMatchObject({ outcome: 'returned' })
    const receipt = view.presented.get(image.seq)
    expect(receipt).toMatchObject({ complete: false })
    expect(receipt?.original.map(({ span }) => span)).toEqual([{ seq: image.seq, block: 0, start: 0, end: 4 }])

    const request = model.requests.at(-1)
    assert.ok(request)
    const shown = request.messages.find((message) => message.content.some((block) => block.type === 'image'))
    assert.ok(shown)
    expect(shown.content).toEqual([
      { type: 'text', text: '附图提问' },
      { type: 'image', offloaded: true, attachment: expect.any(Object) },
    ])
    expect(request.messages.some((message) => message.content.some((block) => block.type === 'text' && block.text.includes('image omitted')))).toBe(false)

    const meter = ctx.tokenMeter
    const derived = session.deriveMessages().find((message) => message.id === image.data.id)
    assert.ok(derived)
    expect(meter.estimateMessage(derived)).toBe(meter.estimateMessage(image.data))
    expect(meter.measure(session).logRevision).toBe(session.seq)
  })
})

it('matches only the exact derived request at the observation point', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx } = fixture
    const { agent, session, image } = await offloadedImageSession(fixture, 'offload-match', '精确匹配')
    const seen: {
      exact?: readonly VisibleMessage[]
      addedText?: readonly VisibleMessage[]
      rewritten?: readonly VisibleMessage[]
      placeholder?: readonly VisibleMessage[]
      strict?: readonly VisibleMessage[]
    } = {}
    ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== session.id) return next()
      const snapshot = ctx.contaxisHost.readProjected(session).snapshot
      if (!snapshot) return next()
      const strict = ctx.contaxisHost.read(session).snapshot
      seen.exact = matchRequest(session, snapshot, request, true)
      seen.strict = strict ? matchRequest(session, strict, request, false) : undefined
      const tamper = (edit: (message: GenerateOptions['messages'][number]) => GenerateOptions['messages'][number]) => ({
        ...request,
        messages: request.messages.map(edit),
      })
      seen.addedText = matchRequest(
        session,
        snapshot,
        tamper((message) => ({
          ...message,
          content: message.content.map((block) =>
            block.type === 'text' ? { ...block, text: block.text + ' [image omitted to fit request image limits; x]' } : block
          ),
        })),
        true
      )
      seen.rewritten = matchRequest(
        session,
        snapshot,
        tamper((message) => ({
          ...message,
          content: message.content.map((block) => (block.type === 'text' && block.text.length > 0 ? { ...block, text: '改写后的文字' } : block)),
        })),
        true
      )
      seen.placeholder = matchRequest(
        session,
        snapshot,
        tamper((message) => ({
          ...message,
          content: message.content.some((block) => block.type === 'image')
            ? [{ type: 'text', text: '[image omitted to fit request image limits; attachment sha256:00000000]' }]
            : message.content,
        })),
        true
      )
      return next()
    })
    await send(agent, '继续文本')
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    expect(seen.exact?.map(({ node }) => node.seq)).toContain(image.seq)
    expect(seen.strict).toBeUndefined()
    expect(seen.addedText).toBeUndefined()
    expect(seen.rewritten).toBeUndefined()
    expect(seen.placeholder).toBeUndefined()
  })
})

it('records no presentation for failed or cancelled requests and drops it on reopen', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model, resume } = fixture
    const { created, agent, session, image } = await offloadedImageSession(fixture, 'offload-outcomes', '失败附图')
    const start = read(ctx, session)

    model.enqueue(agent, { outcome: 'overflow' })
    await send(agent, '失败请求')
    const failed = read(ctx, session)
    expect(failed.presented.has(image.seq)).toBe(false)
    expect(failed.failed).toBe(start.failed + 1)
    expect(failed.returned).toBe(start.returned)

    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        agent.cancel({ kind: 'user' })
      },
    })
    await send(agent, '取消请求')
    const cancelled = read(ctx, session)
    expect(cancelled.presented.has(image.seq)).toBe(false)
    expect(cancelled.cancelled).toBeGreaterThanOrEqual(1)
    expect(cancelled.returned).toBe(start.returned)

    await send(agent, '正常请求')
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    expect(read(ctx, session).presented.get(image.seq)?.original).toHaveLength(1)

    await ctx.sessions.flush(session)
    await created.dispose()
    const restored = (await resume(session.id)).agent.session
    expect(read(ctx, restored).presented.size).toBe(0)
    expect(ctx.contaxisHost.readProjected(restored).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  })
})
