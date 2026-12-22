import { CommandId } from '@deepseek-ai/dsh-commands'
import { createAssistantMessage, createDeveloperMessage, createSystemMessage, createToolResultMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
  type SurfaceOp,
} from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import { applyEvent, initSnapshot, reconcileSnapshot, snapshotSchema } from '../../../src/session/projection'

const header: SessionHeader = { id: SessionId('replay'), createdAt: 42, version: SESSION_FORMAT_VERSION, isSeeded: false }

function user(seq: number, text: string, surfaceOp: SurfaceOp = 'append', sources?: number[]): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq,
    data: { id: MessageId('shared-id'), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    surfaceOp,
    sourceEventSeqs: sources?.map(SessionSeq),
  }
}

function replace(start: number, end: number): SurfaceOp {
  return { op: 'replace', startSeq: SessionSeq(start), endSeq: SessionSeq(end) }
}

describe('session projection', () => {
  it('uses position for replacements, preserving direct citations and the actual shadowed order', () => {
    const log: SessionEvent[] = [
      user(0, '原文'),
      user(1, '第二条'),
      user(2, '第三条'),
      user(3, '同 ID 裁剪', replace(0, 0), [0]),
      user(4, '再替换', replace(3, 1), [1, 0, 3]),
    ]
    const initial = initSnapshot(header, 0)
    const before = log.slice(0, 4).reduce(applyEvent, initial)
    expect(before.visible.map(({ seq }) => seq)).toEqual([3, 1, 2])

    const after = applyEvent(before, log[4])
    expect(after).toMatchObject({
      replacements: 2,
      revision: 5,
      uncertain: false,
      visible: [{ seq: 4, messageId: 'shared-id', sources: [1, 0, 3], replaced: [3, 1] }, { seq: 2 }],
    })
    const host = foldSurface(log)
    expect(after.visible.map(({ seq }) => seq)).toEqual(host.nodes)
    expect(after.visible[0].replaced).toEqual(host.replacements[1].shadowedSeqs)
    expect(after).toEqual(log.reduce(applyEvent, initial))
    expect(before.visible.map(({ seq }) => seq)).toEqual([3, 1, 2])
    expect(snapshotSchema.parse(JSON.parse(JSON.stringify(after)))).toEqual(after)
  })

  it('keeps empty nodes as positions using the host message rules', () => {
    const source = { kind: 'user' } as const
    const log: SessionEvent[] = [
      { seq: SessionSeq(0), time: 0, type: 'system/message', data: { turn: 0, step: 0, message: createSystemMessage('') }, surfaceOp: 'append' },
      {
        seq: SessionSeq(1),
        time: 0,
        type: 'developer/message',
        data: { turn: 0, step: 0, message: createDeveloperMessage({ content: [], source }) },
        surfaceOp: 'append',
      },
      user(2, ''),
      {
        seq: SessionSeq(3),
        time: 0,
        type: 'assistant/message',
        data: { turn: 0, step: 0, message: createAssistantMessage({ content: [], source: { provider: 'fixture', model: 'fixture' } }), stream: [] },
        surfaceOp: 'append',
      },
      {
        seq: SessionSeq(4),
        time: 0,
        type: 'tool/result',
        data: { turn: 0, step: 0, message: createToolResultMessage({ callId: ToolCallId('fixture'), isError: false, content: [] }) },
        surfaceOp: 'append',
      },
    ]
    const initial = initSnapshot(header, 0)
    const state = log.reduce(applyEvent, initial)
    expect(state.visible.map(({ role, empty }) => [role, empty])).toEqual([
      ['system', true],
      ['developer', true],
      ['user', false],
      ['assistant', true],
      ['tool', false],
    ])
    expect(state.visible.map(({ seq }) => seq)).toEqual(foldSurface(log).nodes)
    expect(applyEvent(state, user(5, '替换空头', replace(0, 1), [0, 1])).visible[0].replaced).toEqual([0, 1])
  })

  it('keeps independent same-text messages and ignores command logs and event redelivery by reference', () => {
    const original = user(0, '确认 A')
    const command: SessionEvent<'command/done'> = {
      seq: SessionSeq(1),
      time: 1,
      type: 'command/done',
      data: { commandId: CommandId('inspect'), kind: 'success', text: '确认 A', sourceEventSeq: original.seq },
    }
    const repeated = user(2, '确认 A')
    const first = applyEvent(initSnapshot(header, 0), original)

    expect(applyEvent(first, command)).toBe(first)
    expect(applyEvent(first, original)).toBe(first)

    const latest = applyEvent(first, repeated)
    expect(latest).toMatchObject({ revision: 3, visible: [{ seq: 0 }, { seq: 2 }] })
    expect(applyEvent(latest, original)).toBe(latest)
    expect(applyEvent(latest, repeated)).toBe(latest)
  })

  it.each([replace(0, 1), replace(1, 0), replace(0, 8)])('becomes uncertain when a replacement cannot be proved: %o', (op) => {
    const before = [user(0, '首条'), user(1, '末条')].reduce(applyEvent, initSnapshot(header, 0))
    const result = applyEvent(before, user(2, '无法核实', op, [0]))
    expect(result).toMatchObject({ revision: 3, uncertain: true, replacements: 0 })
    expect(result.visible).toBe(before.visible)
    expect(applyEvent(result, user(3, '新条目'))).toBe(result)
  })

  it('compares the reopened surface by ordered sequences, replacement count, and session key', () => {
    const state = [user(0, '首条'), user(1, '末条'), user(2, '替换', replace(0, 0), [0])].reduce(applyEvent, initSnapshot(header, 0))
    const session = {
      header,
      inheritedEventCount: SessionLogOffset(0),
      surface: { nodes: [SessionSeq(2), SessionSeq(1)], systemNodes: [], replaceGeneration: 1, contentGeneration: 1 },
    }

    expect(reconcileSnapshot(state, session)).toBe(state)
    expect(reconcileSnapshot(state, { ...session, header: { ...header, createdAt: 43 } })).toMatchObject({ uncertain: true })
    expect(reconcileSnapshot(state, { ...session, surface: { ...session.surface, nodes: [...session.surface.nodes].reverse() } })).toMatchObject({
      uncertain: true,
    })
    expect(reconcileSnapshot(state, { ...session, surface: { ...session.surface, contentGeneration: 2 } })).toMatchObject({ uncertain: true })
  })
})
