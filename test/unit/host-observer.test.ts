import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionEventMap, SessionHeader, SurfaceOp } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { expect, it, vi } from 'vitest'
import { createObserver } from '../../src/dsh/observer'
import { applyEvent, initSnapshot } from '../../src/session/projection'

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
        finish() {
          observer.onFrame(agent, {
            type: 'chunk',
            attemptId: id,
            revision: ++revision,
            time: 0,
            index: 0,
            chunk: { type: 'finish', reason: { kind: 'stop' } },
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
      reply(interrupted = false) {
        return append(
          'assistant/message',
          {
            ...position,
            stream: [],
            ...(interrupted ? { interrupted: true } : {}),
            message: createAssistantMessage({ content: [text('response')], source: route }),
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
  failed.end(step.fail())
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, failed: 1, returned: 0, presented: new Map() })
  expect(f.readEvents).not.toHaveBeenCalled()

  const retry = step.attempt()
  retry.stream()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1 })
  retry.announce()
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

it('attributes a replacement only to its visible version, even when it retains the message ID', () => {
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
  expect(f.read().presented.get(replacement.seq)).toMatchObject({ original: [], complete: false })
  expect(f.read().presented.has(original.seq)).toBe(false)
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

it.each(['start', 'stream'])('discards a lone %s on settlement before matching a retry', (firstHalf) => {
  const f = fixture()
  const user = createUserMessage({ content: [text('original')], source: { kind: 'user' } })
  const input = f.append('user/message', user, 'append')
  const step = f.begin(1)
  const orphan = step.attempt()
  if (firstHalf === 'start') orphan.announce()
  else orphan.stream()
  orphan.finish()
  if (firstHalf === 'start') orphan.stream()
  orphan.end(step.fail())
  // An envelope arriving after an unpaired terminal is ambiguous until a fresh start opens.
  step.attempt().stream()
  const retry = step.attempt()
  retry.announce()
  expect(f.read()).toMatchObject({ requests: 0, attempts: 0 })
  retry.stream()
  retry.finish()
  const reply = step.reply()
  retry.end(reply)
  step.end()
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, returned: 1 })
  expect(f.read().presented.get(input.seq)?.replySeq).toBe(reply.seq)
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
  expect(f.read()).toMatchObject({ requests: 1, attempts: 1, returned: 0, presented: new Map() })
})
