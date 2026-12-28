import assert from 'node:assert/strict'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { matchRequest, type VisibleMessage } from '../../../src/dsh/observe/presentation'
import { loadContaxis, managedDefinition, read } from '../../support/contaxis-fixture'
import { send, withDshFixture } from '../../support/dsh-fixture'
import { appendOffload, imageContent, imageToolName, installImageOffloadProjection, registerImageTool } from '../../support/offload-fixture'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

function delayNodeRead(session: Session, target: number) {
  const base = session.readEvents.bind(session)
  const entered = gate()
  const release = gate()
  let armed = true
  const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
    if (armed && from === SessionLogOffset(target) && to === SessionLogOffset(target + 1)) {
      armed = false
      entered.resolve()
      await release.promise
    }
    return base(from, to)
  })
  return { entered: entered.promise, release: release.resolve, spy }
}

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

it('holds a matched presentation internal until its proof finishes after the return', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx } = fixture
    const { agent, session, image } = await offloadedImageSession(fixture, 'offload-return-first', '退后证明的附图')
    const delayed = delayNodeRead(session, image.seq)
    const sent = send(agent, '继续文本')
    await delayed.entered
    await sent
    // The reply committed while the proof still reads an original: nothing is published, not even a placeholder.
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)
    expect(read(ctx, session).returned).toBeGreaterThanOrEqual(1)
    delayed.release()
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    const reply = (await session.readEvents())
      .filter((event) => event.type === 'assistant/message' && event.data.message.content.some((block) => block.type === 'text'))
      .at(-1)
    assert.ok(reply)
    expect(read(ctx, session).presented.get(image.seq)).toMatchObject({
      complete: false,
      replySeq: reply.seq,
      original: [{ replySeq: reply.seq, span: { seq: image.seq, block: 0, start: 0, end: 7 } }],
    })
    delayed.spy.mockRestore()
  })
})

it('holds a finished proof internal until the reply commits', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, session, image } = await offloadedImageSession(fixture, 'offload-proof-first', '先证明后返回的附图')
    const reply = gate()
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        await reply.promise
      },
    })
    const reads = vi.spyOn(session, 'readEvents')
    const sent = send(agent, '继续文本')
    await expect.poll(() => reads.mock.calls.some(([from, to]) => from === SessionLogOffset(image.seq) && to === SessionLogOffset(image.seq + 1))).toBe(true)
    await new Promise((done) => setTimeout(done, 20))
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)
    reply.resolve()
    await sent
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    expect(read(ctx, session).presented.get(image.seq)?.original).toHaveLength(1)
    reads.mockRestore()
  })
})

it('drops a pending presentation when the log gains an event it cannot attribute', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx } = fixture
    const { agent, session, image } = await offloadedImageSession(fixture, 'offload-foreign-suffix', '后缀未知时的附图')
    const delayed = delayNodeRead(session, image.seq)
    const sent = send(agent, '继续文本')
    await delayed.entered
    await sent
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '外部插入的文本' }] }), {
      surfaceOp: 'append',
    })
    delayed.release()
    await new Promise((done) => setTimeout(done, 50))
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)
    await send(agent, '后续正常请求')
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    delayed.spy.mockRestore()
  })
})

it('keeps the earlier published record when later requests fail or cancel and drops cancelled ones', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, session, image } = await offloadedImageSession(fixture, 'offload-keep-old', '已有记录的附图')
    await send(agent, '正常呈现')
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.complete).toBe(false)
    const published = read(ctx, session).presented.get(image.seq)
    expect(published?.original).toHaveLength(1)

    model.enqueue(agent, { outcome: 'overflow' })
    await send(agent, '失败请求')
    expect(read(ctx, session).presented.get(image.seq)).toEqual(published)

    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        agent.cancel({ kind: 'user' })
      },
    })
    await send(agent, '取消请求')
    await new Promise((done) => setTimeout(done, 50))
    expect(read(ctx, session).presented.get(image.seq)).toEqual(published)

    const second = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent('第二张附图') }), { surfaceOp: 'append' })
    appendOffload(session, [{ seq: second.seq, imageIndexes: [0] }])
    const delayed = delayNodeRead(session, second.seq)
    const sent = send(agent, '再次正常请求')
    await delayed.entered
    await sent
    expect(read(ctx, session).presented.get(second.seq)).toBeUndefined()
    delayed.release()
    await expect.poll(() => read(ctx, session).presented.get(second.seq)?.complete).toBe(false)
    expect(read(ctx, session).presented.get(image.seq)).toEqual(published)
    delayed.spy.mockRestore()
  })
})

it('publishes no presentation when a same-name projection rewrites the offloaded text', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx } = fixture
    await loadContaxis(ctx)
    await ctx.agentPresets.register(managedDefinition)
    installImageOffloadProjection(ctx, 'rewrite')
    const created = await fixture.create('offload-present-rewrite')
    const { agent } = created
    const session = agent.session
    await send(agent, '开场文本')
    const image = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent('同名改写的附图') }), {
      surfaceOp: 'append',
    })
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    await send(agent, '继续文本')
    await new Promise((done) => setTimeout(done, 100))
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)
    expect(read(ctx, session).returned).toBeGreaterThanOrEqual(2)
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  })
})

type HostFixture = Parameters<Parameters<typeof withDshFixture>[0]>[0]

/** One turn with two real steps: a fixture_image tool call in step 1 and the answer in step 2. */
async function toolTurnSession(fixture: HostFixture, id: string) {
  const { ctx } = fixture
  await loadContaxis(ctx)
  await ctx.agentPresets.register(managedDefinition)
  installImageOffloadProjection(ctx)
  registerImageTool(ctx)
  const created = await fixture.create(id)
  const { agent } = created
  const session = agent.session
  await send(agent, '开场文本')
  const image = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent('门闩附图') }), { surfaceOp: 'append' })
  appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
  return { agent, session, image }
}

function replyAt(events: readonly { type: string; seq: number; data: unknown }[], turn: number, step: number) {
  const reply = events.find(
    (event) =>
      event.type === 'assistant/message' &&
      (event.data as { turn: number; step: number }).turn === turn &&
      (event.data as { turn: number; step: number }).step === step
  )
  assert.ok(reply)
  return { seq: reply.seq, key: { turn, step, attempt: 1 } }
}

it('publishes the first receipt when its proof finishes after its own step ended and before the next step starts', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, session, image } = await toolTurnSession(fixture, 'offload-latch-own-end')
    const delayed = delayNodeRead(session, image.seq)
    const stepTwo = gate()
    const stepTwoHold = gate()
    ctx.on('agent/pre-step', async (input, next) => {
      const decision = await next()
      if (input.agent === agent && input.step === 2) {
        stepTwo.resolve()
        await stepTwoHold.promise
      }
      return decision
    })
    model.enqueue(agent, { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'latch-own' } }, { outcome: 'answer' })
    const sending = send(agent, '读取一个值')
    await delayed.entered
    await stepTwo.promise
    const boundary = session.seq
    const tail = await session.readEvents(SessionLogOffset(boundary - 1), SessionLogOffset(boundary))
    expect(tail.map(({ type }) => type)).toEqual(['step/end'])
    expect(tail[0]).toMatchObject({ data: { turn: 2, step: 1 } })
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)

    delayed.release()
    const events = await session.readEvents()
    const firstReply = replyAt(events, 2, 1)
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.replySeq).toBe(firstReply.seq)
    const published = {
      key: firstReply.key,
      replySeq: firstReply.seq,
      complete: false,
      original: [{ key: firstReply.key, replySeq: firstReply.seq, span: { seq: image.seq, block: 0, start: 0, end: 4 } }],
    }
    expect(read(ctx, session).presented.get(image.seq)).toEqual(published)
    stepTwoHold.resolve()
    await sending
    expect(session.seq).toBeGreaterThan(boundary)
    expect(read(ctx, session).presented.get(image.seq)).toMatchObject({ key: firstReply.key, replySeq: firstReply.seq })
    delayed.spy.mockRestore()
  })
})

it('does not let the next step start vouch for the first pending receipt before its request exists', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, session, image } = await toolTurnSession(fixture, 'offload-latch-step-start')
    const delayed = delayNodeRead(session, image.seq)
    const atRequest = gate()
    const stepTwoHold = gate()
    let boundary = 0
    ctx.on('session/event', (subject, event) => {
      if (boundary === 0 && subject === session && event.type === 'step/start' && event.data.turn === 2 && event.data.step === 2) {
        // Released inside the step/start append itself: the log tail is step/start and agent/request is not dispatched yet.
        boundary = session.seq
        delayed.release()
      }
    })
    ctx.on('agent/request', async ({ agent: target, step }, next) => {
      const config = await next()
      if (target.session === session && step === 2) {
        atRequest.resolve()
        await stepTwoHold.promise
      }
      return config
    })
    model.enqueue(agent, { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'latch-start' } }, { outcome: 'answer' })
    const sending = send(agent, '读取一个值')
    await delayed.entered
    await atRequest.promise
    expect(boundary).toBe(session.seq)
    const tail = await session.readEvents(SessionLogOffset(boundary - 1), SessionLogOffset(boundary))
    expect(tail.map(({ type }) => type)).toEqual(['step/start'])
    expect(tail[0]).toMatchObject({ data: { turn: 2, step: 2 } })
    expect(read(ctx, session)).toMatchObject({ requests: 2, returned: 2 })

    expect(await ctx.contaxisHost.waitForPresentation(session, new AbortController().signal)).toBe(true)
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)
    expect(read(ctx, session)).toMatchObject({ requests: 2, returned: 2 })
    expect(ctx.contaxisHost.presenting(session)).toEqual([])

    stepTwoHold.resolve()
    await sending
    const events = await session.readEvents()
    const secondReply = replyAt(events, 2, 2)
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.replySeq).toBe(secondReply.seq)
    expect(read(ctx, session).presented.get(image.seq)?.key).toEqual(secondReply.key)
    delayed.spy.mockRestore()
  })
})

it('drops the first pending receipt when the next request entered the adapter and has not returned', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, session, image } = await toolTurnSession(fixture, 'offload-latch-entered')
    const delayed = delayNodeRead(session, image.seq)
    const entered = gate()
    const replyGate = gate()
    model.enqueue(
      agent,
      { outcome: 'tool', tool: { name: imageToolName, arguments: {}, callId: 'latch-entered' } },
      {
        outcome: 'answer',
        async beforeReply() {
          entered.resolve()
          await replyGate.promise
        },
      }
    )
    const sending = send(agent, '读取一个值')
    await delayed.entered
    await entered.promise
    // The log can still end at step/start: entering the adapter is shown by the observed request.
    const tail = await session.readEvents(SessionLogOffset(session.seq - 1), SessionLogOffset(session.seq))
    expect(tail.map(({ type }) => type)).toEqual(['step/start'])
    expect(read(ctx, session).requests).toBe(3)
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)

    delayed.release()
    expect(await ctx.contaxisHost.waitForPresentation(session, new AbortController().signal)).toBe(true)
    expect(read(ctx, session).presented.has(image.seq)).toBe(false)

    replyGate.resolve()
    await sending
    const events = await session.readEvents()
    const secondReply = replyAt(events, 2, 2)
    await expect.poll(() => read(ctx, session).presented.get(image.seq)?.replySeq).toBe(secondReply.seq)
    expect(read(ctx, session).presented.get(image.seq)?.key).toEqual(secondReply.key)
    delayed.spy.mockRestore()
  })
})
