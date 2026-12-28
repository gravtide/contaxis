import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionEventMap, SessionHeader, SurfaceOp } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { expect, it, vi } from 'vitest'
import { createObserver } from '../../../../src/dsh/observe/observer'
import { applyEvent, initSnapshot } from '../../../../src/session/projection'

const route = { provider: 'fixture', model: 'fixture' }
const text = (value: string) => ({ type: 'text' as const, text: value })

function fixture() {
  const header: SessionHeader = { id: SessionId('session'), createdAt: 42, version: SESSION_FORMAT_VERSION, isSeeded: false }
  const events: SessionEvent[] = []
  let snapshot = initSnapshot(header, 0)
  const observer = createObserver(() => snapshot)
  const preset = observer.attachPreset()
  const readEvents = vi.fn(async (start: number, end: number) => events.slice(start, end))
  const session = {
    id: header.id,
    header,
    inheritedEventCount: SessionLogOffset(0),
    get seq() {
      return events.length
    },
    eventAt(seq: number) {
      return events[seq]
    },
    deriveEventMessage(event: SessionEvent) {
      return deriveEventMessage(event)
    },
    get surface() {
      const { nodes, replacements } = foldSurface(events)
      return { nodes, contentGeneration: replacements.length, replaceGeneration: replacements.length }
    },
    deriveMessages() {
      const { nodes, projectedMessages } = foldSurface(events)
      return nodes.flatMap((seq) => deriveEventMessage(events[seq], projectedMessages) ?? [])
    },
    readEvents,
  } as unknown as Session
  const agent = { session } as Agent
  let revision = 0

  function append<K extends keyof SessionEventMap>(type: K, data: SessionEventMap[K], surfaceOp?: SurfaceOp, sourceEventSeqs?: readonly number[]) {
    const seq = SessionSeq(events.length)
    const event = { type, data, seq, time: seq, surfaceOp, sourceEventSeqs: sourceEventSeqs?.map(SessionSeq) } as SessionEvent
    snapshot = applyEvent(snapshot, event)
    events.push(event)
    observer.onEvent(session, event)
    return event as unknown as SessionEvent<K>
  }

  function begin(turn: number) {
    const position = { turn, step: 1 }
    const controller = new AbortController()
    preset.bind(agent, position, controller.signal)
    append('step/start', position)
    function attempt(messages = session.deriveMessages()) {
      const request: GenerateOptions = { ...route, messages, signal: controller.signal, sessionId: session.id }
      const id = String(++revision) as AssistantStreamFrame['attemptId']
      return {
        announce() {
          const frame = { type: 'start', attemptId: id, revision: ++revision, ...position } as const
          observer.onFrame(agent, frame)
          observer.onFrame(agent, frame)
        },
        stream() {
          observer.onRequest(agent, request)
          observer.onRequest(agent, request)
        },
        finish(kind: 'stop' | 'max-tokens' = 'stop') {
          observer.onFrame(agent, {
            type: 'chunk',
            attemptId: id,
            revision: ++revision,
            time: 0,
            index: 0,
            chunk: { type: 'finish', reason: { kind } },
          })
        },
        end(event: SessionEvent<'assistant/attempt' | 'assistant/message'>) {
          const frame = {
            type: 'end',
            attemptId: id,
            revision: ++revision,
            index: 1,
            outcome: { kind: 'committed', eventType: event.type, seq: event.seq },
          } as const
          observer.onFrame(agent, frame)
          observer.onFrame(agent, frame)
        },
      }
    }
    return {
      controller,
      attempt,
      start(messages = session.deriveMessages()) {
        const current = attempt(messages)
        current.stream()
        current.announce()
        return current
      },
      reply(interrupted = false, content = [text('response')]) {
        return append(
          'assistant/message',
          {
            ...position,
            stream: [],
            ...(interrupted ? { interrupted: true } : {}),
            message: createAssistantMessage({ content, source: route }),
          },
          'append'
        )
      },
      fail() {
        return append('assistant/attempt', { ...position, stream: [] })
      },
      end() {
        append('step/end', position)
      },
    }
  }

  return { observer, preset, session, agent, readEvents, append, begin, read: () => observer.read(session) }
}

it('settles only the successful retry and verifies a tool result that cites its call', async () => {
  const f = fixture()
  f.append('system/message', { turn: 0, step: 0, message: createSystemMessage('') }, 'append')
  const callId = ToolCallId('call')
  const call = f.append('tool/call', { turn: 1, step: 1, callId, name: 'fixture', arguments: '{}' })
  const tool = createToolResultMessage({ callId, isError: false, content: [text('A🧪文')] })
  const original = f.append('tool/result', { turn: 1, step: 1, message: tool }, 'append', [call.seq])
  const step = f.begin(1)
  const failed = step.attempt()
  failed.announce()
  expect(f.read()).toMatchObject({ requests: 0, attempts: 0 })
  failed.stream()
  const failure = step.fail()
  failed.end(failure)
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, failed: 1, returned: 0, presented: new Map() })
  expect(f.readEvents).not.toHaveBeenCalled()

  const retry = step.attempt()
  retry.stream()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1 })
  retry.announce()
  f.observer.onEvent(f.session, failure)
  retry.finish()
  const reply = step.reply()
  retry.end(reply)
  step.end()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 2, failed: 1, returned: 1 })
  await vi.waitFor(() => {
    expect(f.read().presented.get(original.seq)).toEqual({
      key: { turn: 1, step: 1, attempt: 2 },
      replySeq: reply.seq,
      complete: true,
      original: [{ key: { turn: 1, step: 1, attempt: 2 }, replySeq: reply.seq, span: { seq: original.seq, block: 0, start: 0, end: 3 } }],
    })
  })
  const nextStep = f.begin(2)
  const next = nextStep.start()
  next.finish()
  next.end(nextStep.reply())
  nextStep.end()
  await vi.waitFor(() => expect(f.readEvents).toHaveBeenCalledWith(reply.seq, reply.seq + 1))
  expect(f.readEvents.mock.calls.filter(([start]) => start === original.seq)).toHaveLength(1)
  const reads = f.readEvents.mock.calls.length
  expect(f.read()).toEqual(f.read())
  expect(f.readEvents).toHaveBeenCalledTimes(reads)
})

it('attributes a replacement only to its visible version, even when it retains the message ID', async () => {
  const f = fixture()
  const user = createUserMessage({ content: [text('original')], source: { kind: 'user' } })
  const original = f.append('user/message', user, 'append')
  const replacement = f.append('user/message', { ...user, content: [text('summary')] }, { op: 'replace', startSeq: original.seq, endSeq: original.seq }, [
    original.seq,
  ])
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  step.end()
  await vi.waitFor(() => expect(f.read().presented.get(replacement.seq)).toMatchObject({ original: [], complete: false }))
  expect(f.read().presented.has(original.seq)).toBe(false)
})

it('publishes a same-step retry under the retry attempt and never under the failed first attempt', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const failed = step.attempt()
  failed.announce()
  failed.stream()
  await blocked.reached
  const failure = step.fail()
  failed.end(failure)
  const retry = step.attempt()
  retry.stream()
  retry.announce()
  retry.finish()
  const reply = step.reply()
  expect(f.read().presented.size).toBe(0)
  retry.end(reply)
  step.end()
  blocked.release()
  await vi.waitFor(() =>
    expect(f.read().presented.get(input.seq)).toEqual({
      key: { turn: 1, step: 1, attempt: 2 },
      replySeq: reply.seq,
      complete: true,
      original: [{ key: { turn: 1, step: 1, attempt: 2 }, replySeq: reply.seq, span: { seq: input.seq, block: 0, start: 0, end: 8 } }],
    })
  )
  expect(f.read().presented.size).toBe(1)
  expect(f.read()).toMatchObject({ requests: 1, attempts: 2, failed: 1, returned: 1 })
})

it('lets a pending presentation cross command lifecycle events', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  const reply = step.reply()
  attempt.end(reply)
  await blocked.reached
  f.append('command/run' as never, { commandId: 'cmd-cross', name: 'fixture', source: { kind: 'user' } } as never)
  f.append('command/done' as never, { commandId: 'cmd-cross', kind: 'success' } as never)
  step.end()
  expect(f.read().presented.size).toBe(0)
  blocked.release()
  await vi.waitFor(() =>
    expect(f.read().presented.get(input.seq)).toMatchObject({ key: { turn: 1, step: 1, attempt: 1 }, replySeq: reply.seq, complete: true })
  )
})

it('fails closed when a command is accompanied by an unowned surface append', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  await blocked.reached
  f.append('command/run' as never, { commandId: 'cmd-append', name: 'fixture', source: { kind: 'user' } } as never)
  f.append('user/message', createUserMessage({ content: [text('injected')], source: { kind: 'user' } }), 'append')
  f.append('command/done' as never, { commandId: 'cmd-append', kind: 'success' } as never)
  step.end()
  blocked.release()
  await new Promise((done) => setTimeout(done, 10))
  expect(f.read().presented.has(input.seq)).toBe(false)
  expect(f.read().presented.size).toBe(0)
})

it.each([true, false])('keeps cancellation separate from presentation when interrupted is %s', (interruptedMessage) => {
  const f = fixture()
  const user = createUserMessage({ content: [text('committed')], source: { kind: 'user' } })
  f.append('user/message', user, 'append')
  const first = f.begin(1)
  const interrupted = first.attempt()
  interrupted.announce()
  interrupted.stream()
  interrupted.finish()
  const committed = first.reply(interruptedMessage)
  first.controller.abort()
  interrupted.end(committed)
  first.end()
  const second = f.begin(2)
  const unmatched = second.start([{ ...user, content: [text('different body')] }])
  unmatched.finish()
  unmatched.end(second.reply())
  second.end()
  expect(f.read()).toMatchObject({ requests: 2, attempts: 2, cancelled: 1, returned: 1, unmapped: 1, presented: new Map() })
  expect(f.readEvents).not.toHaveBeenCalled()
})

it.each(['start', 'stream'])('blocks pairing for the step after an unpaired %s settles', async (firstHalf) => {
  const f = fixture()
  const user = createUserMessage({ content: [text('original')], source: { kind: 'user' } })
  const input = f.append('user/message', user, 'append')
  const step = f.begin(1)
  const orphan = step.attempt()
  if (firstHalf === 'start') orphan.announce()
  else orphan.stream()
  orphan.finish()
  orphan.end(step.fail())
  const retry = step.attempt()
  retry.announce()
  // The first actual observation of A's envelope can arrive after B.start.
  orphan.stream()
  expect(f.read()).toMatchObject({ requests: 0, attempts: 0 })
  retry.finish()
  const reply = step.reply()
  retry.end(reply)
  step.end()
  expect(f.read()).toMatchObject({ requests: 0, attempts: 0, returned: 0, presented: new Map() })
  expect(f.readEvents).not.toHaveBeenCalled()

  const newStep = f.begin(2)
  const current = newStep.start()
  current.finish()
  const currentReply = newStep.reply()
  current.end(currentReply)
  newStep.end()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, returned: 1 })
  await vi.waitFor(() => expect(f.read().presented.get(input.seq)?.replySeq).toBe(currentReply.seq))
})

it('keeps route-dependent nodes visible while only recording known text coverage', async () => {
  const f = fixture()
  const source = { kind: 'user' } as const
  const developer = f.append(
    'developer/message',
    {
      turn: 1,
      step: 1,
      message: createDeveloperMessage({ content: [text('route-dependent developer content')], source }),
    },
    'append'
  )
  const attachmentId = 'fixture-attachment' as Extract<ContentBlock, { type: 'file' }>['attachment']['attachmentId']
  const file = { type: 'file', attachment: { attachmentId, name: 'fixture.txt', bytes: 4 } } as const
  const image = { type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 4, width: 1, height: 1 } } as const
  const attachments = f.append('user/message', createUserMessage({ content: [file, image], source }), 'append')
  const mixed = f.append('user/message', createUserMessage({ content: [file, text('A🧪'), image], source }), 'append')
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  step.end()

  expect(f.read().snapshot?.visible.map(({ seq }) => seq)).toEqual(expect.arrayContaining([developer.seq, attachments.seq, mixed.seq]))
  expect(f.read().presented.has(developer.seq)).toBe(false)
  expect(f.read().presented.has(attachments.seq)).toBe(false)
  await vi.waitFor(() =>
    expect(f.read().presented.get(mixed.seq)).toMatchObject({
      complete: false,
      original: [{ span: { seq: mixed.seq, block: 1, start: 0, end: 2 } }],
    })
  )
  expect(f.readEvents.mock.calls.filter(([start, end]) => end - start === 1)).toEqual([[mixed.seq, mixed.seq + 1]])
})

it.each(['implicit-stop', 'max-tokens'])('counts a normal committed reply with %s', async (finish) => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('input')], source: { kind: 'user' } }), 'append')
  const step = f.begin(1)
  const attempt = step.start()
  if (finish === 'max-tokens') attempt.finish('max-tokens')
  const reply = finish === 'max-tokens' ? step.reply(false, []) : step.reply()
  attempt.end(reply)
  step.end()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, returned: 1, unknown: 0, latest: { outcome: 'returned' } })
  await vi.waitFor(() => expect(f.read().presented.get(input.seq)?.replySeq).toBe(reply.seq))
})

it.each(['step/end', 'turn/end'] as const)('closes an attempt exactly once when %s arrives without a stream end', (boundary) => {
  const f = fixture()
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  const reply = step.reply()
  if (boundary === 'step/end') step.end()
  else f.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  const outcome = boundary === 'step/end' ? 'unknown' : 'cancelled'
  attempt.end(reply)
  step.end()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, returned: 0, [outcome]: 1, latest: { outcome }, presented: new Map() })
})

it('does not count an overlapping pair of distinct main envelopes as one attempt', () => {
  const f = fixture()
  const step = f.begin(1)
  const first = step.attempt()
  first.stream()
  step.attempt().stream()
  first.announce()
  first.finish()
  first.end(step.reply())
  step.end()
  expect(f.read()).toMatchObject({ requests: 0, attempts: 0, returned: 0, presented: new Map() })
})

it('requires the real step boundary and a live preset registration', () => {
  const f = fixture()
  const controller = new AbortController()
  const request = { ...route, messages: [], signal: controller.signal, sessionId: f.session.id }
  const position = { turn: 1, step: 1 }
  f.preset.bind(f.agent, position, controller.signal)
  f.observer.onRequest(f.agent, request)
  f.observer.onFrame(f.agent, { ...position, type: 'start', attemptId: 'rejected' as AssistantStreamFrame['attemptId'], revision: 1 })
  f.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
  const second = f.begin(2)
  const attempt = second.start()
  f.preset.dispose()
  attempt.finish()
  attempt.end(second.reply())
  second.end()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, returned: 0, unknown: 1, latest: { outcome: 'unknown' }, presented: new Map() })
})

function blockedRead(f: ReturnType<typeof fixture>, seq: number) {
  const base = f.readEvents.getMockImplementation()!
  let release: (() => void) | undefined
  let held = false
  const reached = new Promise<void>((resolve) => {
    f.readEvents.mockImplementation(async (start: number, end: number) => {
      if (!held && start === seq && end === seq + 1) {
        held = true
        resolve()
        await new Promise<void>((done) => (release = done))
      }
      return base(start, end)
    })
  })
  return { reached, release: () => release?.() }
}

it('publishes a pending presentation after its own step ends and tool events', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  const reply = step.reply()
  attempt.end(reply)
  await blocked.reached
  const callId = ToolCallId('call-latch')
  const call = f.append('tool/call', { turn: 1, step: 1, callId, name: 'fixture', arguments: '{}' })
  f.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId, isError: false, content: [text('tool')] }) }, 'append', [call.seq])
  step.end()
  expect(f.read().presented.has(input.seq)).toBe(false)
  blocked.release()
  await vi.waitFor(() =>
    expect(f.read().presented.get(input.seq)).toEqual({
      key: { turn: 1, step: 1, attempt: 1 },
      replySeq: reply.seq,
      complete: true,
      original: [{ key: { turn: 1, step: 1, attempt: 1 }, replySeq: reply.seq, span: { seq: input.seq, block: 0, start: 0, end: 8 } }],
    })
  )
})

it('does not let the next step start vouch for an earlier pending presentation', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  await blocked.reached
  step.end()
  f.begin(2)
  blocked.release()
  await new Promise((done) => setTimeout(done, 10))
  expect(f.read().presented.has(input.seq)).toBe(false)
  expect(f.read().presented.size).toBe(0)
})

it('drops a pending presentation when the next matched request enters', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  await blocked.reached
  step.end()

  const second = f.begin(2)
  const next = second.start()
  next.finish()
  const nextReply = second.reply()
  next.end(nextReply)
  second.end()
  blocked.release()
  await vi.waitFor(() =>
    expect(f.read().presented.get(input.seq)).toEqual({
      key: { turn: 2, step: 1, attempt: 1 },
      replySeq: nextReply.seq,
      complete: true,
      original: [{ key: { turn: 2, step: 1, attempt: 1 }, replySeq: nextReply.seq, span: { seq: input.seq, block: 0, start: 0, end: 8 } }],
    })
  )
  await vi.waitFor(() => expect(f.read().returned).toBe(2))
})

it('drops a pending presentation when an unmatched request enters the next step', async () => {
  const f = fixture()
  const user = createUserMessage({ content: [text('original')], source: { kind: 'user' } })
  const input = f.append('user/message', user, 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  await blocked.reached
  step.end()

  const second = f.begin(2)
  const next = second.start([{ ...user, content: [text('different body')] }])
  next.finish()
  next.end(second.reply())
  second.end()
  blocked.release()
  await vi.waitFor(() => expect(f.read().returned).toBe(2))
  expect(f.read().unmapped).toBe(1)
  expect(f.read().presented.size).toBe(0)
})

it('drops a pending presentation when the session releases', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  await blocked.reached
  f.observer.release(f.session)
  blocked.release()
  await new Promise((done) => setTimeout(done, 10))
  expect(f.read().presented.has(input.seq)).toBe(false)
})

it('drops a pending presentation when an unknown envelope loses correlation', async () => {
  const f = fixture()
  const input = f.append('user/message', createUserMessage({ content: [text('original')], source: { kind: 'user' } }), 'append')
  const blocked = blockedRead(f, input.seq)
  const step = f.begin(1)
  const attempt = step.start()
  attempt.finish()
  attempt.end(step.reply())
  await blocked.reached
  f.observer.onFrame(f.agent, {
    type: 'chunk',
    attemptId: 'unknown' as AssistantStreamFrame['attemptId'],
    revision: 1_000_000,
    time: 0,
    index: 0,
    chunk: { type: 'finish', reason: { kind: 'stop' } },
  })
  blocked.release()
  await new Promise((done) => setTimeout(done, 10))
  expect(f.read().presented.has(input.seq)).toBe(false)
})
