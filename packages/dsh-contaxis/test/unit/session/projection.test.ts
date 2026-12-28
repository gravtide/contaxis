import { CommandId } from '@deepseek-ai/dsh-commands'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  MessageId,
  ToolCallId,
  type ContentBlock,
  type Message,
} from '@deepseek-ai/dsh-llm'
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
import {
  applyEvent,
  initSnapshot,
  projectionExplained,
  reconcileSnapshot,
  reconcileStructuralSnapshot,
  sessionSnapshotSchemaVersion,
  snapshotSchema,
} from '../../../src/session/projection'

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

const imageAttachment = 'fixture-image' as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

function imageUser(seq: number, text: string, images: number, surfaceOp: SurfaceOp = 'append', sources?: number[]): SessionEvent<'user/message'> {
  const content: ContentBlock[] = [{ type: 'text', text }]
  for (let index = 0; index < images; index++) {
    content.push({
      type: 'image',
      attachment: { attachmentId: imageAttachment, mediaType: 'image/png', bytes: 4, width: 1, height: 1 },
    })
  }
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq,
    data: { id: MessageId('img-' + String(seq)), role: 'user', content, source: { kind: 'user' } },
    surfaceOp,
    sourceEventSeqs: sources?.map(SessionSeq),
  }
}

function offload(seq: number, targets: readonly { readonly seq: number; readonly imageIndexes: readonly number[] }[]): SessionEvent {
  return { type: 'image/offload', seq: SessionSeq(seq), time: seq, data: { targets: targets.map((target) => ({ ...target })) } } as unknown as SessionEvent
}

function marked(message: Message, indexes: readonly number[]): Message {
  const selected = new Set(indexes)
  let occurrence = 0
  return {
    ...message,
    content: message.content.map((block) => {
      if (block.type !== 'image') return block
      const index = occurrence++
      return selected.has(index) ? { ...block, offloaded: true } : block
    }),
  }
}

function live(message: Message) {
  return { deriveEventMessage: () => message }
}

describe('image offload projection', () => {
  it('records verified offloaded image indexes and a cumulative event count', () => {
    const log: SessionEvent[] = [
      user(0, '首轮说明'),
      imageUser(1, '图片说明', 2),
      offload(2, [{ seq: 1, imageIndexes: [1] }]),
      imageUser(3, '第二张图', 1),
      offload(4, [
        { seq: 1, imageIndexes: [0] },
        { seq: 3, imageIndexes: [0] },
      ]),
    ]
    const state = log.reduce(applyEvent, initSnapshot(header, 0))
    expect(state).toMatchObject({ revision: 5, offloads: 2, replacements: 0, uncertain: false })
    expect(state.visible.map(({ seq, images, offloaded }) => [seq, images, offloaded])).toEqual([
      [0, 0, []],
      [1, 2, [0, 1]],
      [3, 1, [0]],
    ])
    expect(snapshotSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state)
  })

  it('keeps the cumulative count after a retired node and counts reattached images independently', () => {
    const log: SessionEvent[] = [
      imageUser(0, '首轮图片', 1),
      offload(1, [{ seq: 0, imageIndexes: [0] }]),
      imageUser(2, '摘要', 0, replace(0, 0), [0]),
      imageUser(3, '重新附图', 1),
      offload(4, [{ seq: 3, imageIndexes: [0] }]),
    ]
    const state = log.reduce(applyEvent, initSnapshot(header, 0))
    expect(state).toMatchObject({ offloads: 2, replacements: 1, uncertain: false })
    expect(state.visible.map(({ seq, offloaded }) => [seq, offloaded])).toEqual([
      [2, []],
      [3, [0]],
    ])
    expect(state.visible[0]).toMatchObject({ replaced: [0], images: 0 })
  })

  it.each([
    ['non-array targets', { targets: 'all' }],
    ['empty targets', { targets: [] }],
    ['extra payload field', { targets: [{ seq: 0, imageIndexes: [0] }], note: 'x' }],
    ['missing image indexes', { targets: [{ seq: 0 }] }],
    ['extra target field', { targets: [{ seq: 0, imageIndexes: [0], name: 'x' }] }],
    [
      'duplicate target seq',
      {
        targets: [
          { seq: 0, imageIndexes: [0] },
          { seq: 0, imageIndexes: [1] },
        ],
      },
    ],
    ['negative zero index', { targets: [{ seq: 0, imageIndexes: [-0] }] }],
    ['non-increasing indexes', { targets: [{ seq: 0, imageIndexes: [1, 1] }] }],
    ['index beyond the images', { targets: [{ seq: 0, imageIndexes: [2] }] }],
    ['target not on the surface', { targets: [{ seq: 9, imageIndexes: [0] }] }],
    ['target is an assistant node', { targets: [{ seq: 2, imageIndexes: [0] }] }],
    ['target is the event itself', { targets: [{ seq: 3, imageIndexes: [0] }] }],
  ])('becomes uncertain on an invalid offload payload: %s', (_name, data) => {
    const before = [
      imageUser(0, '图片', 2),
      { ...imageUser(1, '第二张', 0) },
      {
        seq: SessionSeq(2),
        time: 2,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'fixture', model: 'fixture' } }),
          stream: [],
        },
        surfaceOp: 'append',
      } as SessionEvent,
    ].reduce(applyEvent, initSnapshot(header, 0))
    const result = applyEvent(before, { type: 'image/offload', seq: SessionSeq(3), time: 3, data } as unknown as SessionEvent)
    expect(result).toMatchObject({ uncertain: true, offloads: 0, revision: 4 })
    expect(result.visible).toBe(before.visible)
  })

  it('rejects an offload of an inherited node and ignores redelivered offload events', () => {
    const fork = initSnapshot(header, 1)
    const inherited = applyEvent(fork, imageUser(0, '继承图片', 1))
    expect(applyEvent(inherited, offload(1, [{ seq: 0, imageIndexes: [0] }]))).toMatchObject({ uncertain: true, offloads: 0 })

    const before = applyEvent(initSnapshot(header, 0), imageUser(0, '自有图片', 1))
    const accepted = applyEvent(before, offload(1, [{ seq: 0, imageIndexes: [0] }]))
    expect(accepted).toMatchObject({ offloads: 1, uncertain: false })
    expect(applyEvent(accepted, offload(1, [{ seq: 0, imageIndexes: [0] }]))).toBe(accepted)
    expect(applyEvent(accepted, offload(2, [{ seq: 0, imageIndexes: [0] }]))).toMatchObject({ uncertain: true, offloads: 1 })
  })

  it('keeps the strict view uncertain and lets only the verified view consume the offload proof', () => {
    const state = [imageUser(0, '图片说明', 2), offload(1, [{ seq: 0, imageIndexes: [1] }])].reduce(applyEvent, initSnapshot(header, 0))
    const image = imageUser(0, '图片说明', 2).data
    const session = {
      header,
      inheritedEventCount: SessionLogOffset(0),
      surface: { nodes: [SessionSeq(0)], systemNodes: [], replaceGeneration: 0, contentGeneration: 1 },
      deriveMessages: () => [marked(image, [1])],
    }
    expect(reconcileSnapshot(state, session)).toMatchObject({ uncertain: true })
    expect(reconcileStructuralSnapshot(state, session)).toBe(state)
    expect(reconcileStructuralSnapshot(state, { ...session, deriveMessages: () => [image] })).toMatchObject({ uncertain: true })
    expect(reconcileStructuralSnapshot(state, { ...session, surface: { ...session.surface, contentGeneration: 2 } })).toMatchObject({ uncertain: true })
    expect(reconcileStructuralSnapshot(state, { ...session, surface: { ...session.surface, replaceGeneration: 1 } })).toMatchObject({ uncertain: true })
    expect(reconcileStructuralSnapshot(state, { ...session, surface: { ...session.surface, nodes: [] } })).toMatchObject({ uncertain: true })
    expect(sessionSnapshotSchemaVersion).toBe(2)
  })

  it('rejects a v1 checkpoint row at the current schema version so the log replay supplies the state', () => {
    const current = [imageUser(0, '旧版文本', 1)].reduce(applyEvent, initSnapshot(header, 0))
    const legacy = {
      key: current.key,
      revision: current.revision,
      visible: current.visible.map(({ offloaded: _offloaded, ...node }) => node),
      replacements: current.replacements,
      uncertain: false,
    }
    expect(snapshotSchema.safeParse(current).success).toBe(true)
    expect(snapshotSchema.safeParse(legacy).success).toBe(false)
  })

  it('explains a live projection only when exactly the verified image indexes gained the offload mark', () => {
    const event = imageUser(0, '图片说明', 2)
    const original = event.data
    expect(projectionExplained(live(original), event, [])).toBe(true)
    expect(projectionExplained(live(marked(original, [1])), event, [])).toBe(false)
    expect(projectionExplained(live(marked(original, [1])), event, [1])).toBe(true)
    expect(projectionExplained(live(marked(original, [0, 1])), event, [1])).toBe(false)
    expect(projectionExplained(live(marked(original, [0])), event, [1])).toBe(false)
    expect(projectionExplained(live(marked(original, [1])), event, [1, 2])).toBe(false)
    expect(projectionExplained(live(original), event, [1])).toBe(false)
    const textChanged: Message = {
      ...marked(original, [1]),
      content: marked(original, [1]).content.map((block) => (block.type === 'text' ? { ...block, text: '改过的文字' } : block)),
    }
    expect(projectionExplained(live(textChanged), event, [1])).toBe(false)
    const attachmentChanged: Message = {
      ...marked(original, [1]),
      content: marked(original, [1]).content.map((block) =>
        block.type === 'image' && block.offloaded === true ? { ...block, attachment: { ...block.attachment, bytes: 8 } } : block
      ),
    }
    expect(projectionExplained(live(attachmentChanged), event, [1])).toBe(false)
    const identityChanged: Message = { ...marked(original, [1]), id: MessageId('other-id') }
    expect(projectionExplained(live(identityChanged), event, [1])).toBe(false)
  })

  it('rejects a persisted version 1 state that lacks the offload fields', () => {
    const legacy = {
      key: initSnapshot(header, 0).key,
      revision: 2,
      visible: [{ seq: 0, role: 'user', messageId: 'shared-id', empty: false, sources: [], replaced: [] }],
      replacements: 0,
      uncertain: false,
    }
    expect(snapshotSchema.safeParse(legacy).success).toBe(false)
  })
})
