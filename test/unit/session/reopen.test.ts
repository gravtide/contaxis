import { Context } from '@deepseek-ai/cordis'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Session } from '@deepseek-ai/dsh-session-store'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { applyEvent, initSnapshot, reconcileSnapshot, snapshotSchema } from '../../../src/session/projection'
import { readSessionSourceSpan } from '../../../src/session/session-log'
import type { ScopedSourceSpan } from '../../../src/session/sources'

const header: SessionHeader = { id: SessionId('session-source'), createdAt: 42, version: SESSION_FORMAT_VERSION, isSeeded: true }
const inheritedEventCount = SessionLogOffset(1)
const key = initSnapshot(header, inheritedEventCount).key

function user(seq: number, text: string): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq,
    data: { id: MessageId('same-id'), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    surfaceOp: 'append',
  }
}

describe('session source recovery', () => {
  const reference: ScopedSourceSpan = { session: key, span: { seq: 0, block: 0, start: 1, end: 2 } }
  const original = user(0, '中𠮷文')
  const command: SessionEvent<'command/done'> = {
    type: 'command/done',
    seq: SessionSeq(1),
    time: 1,
    data: { commandId: CommandId('inspect-1'), kind: 'success', sourceEventSeq: original.seq, text: '中𠮷文' },
  }

  it('reads the original inherited text by its exact sequence after nested replacements', async () => {
    const first = {
      ...user(2, '𠮷'),
      surfaceOp: { op: 'replace' as const, startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
      sourceEventSeqs: [SessionSeq(0)],
    }
    const latest = {
      ...user(3, '摘要'),
      surfaceOp: { op: 'replace' as const, startSeq: SessionSeq(2), endSeq: SessionSeq(2) },
      sourceEventSeqs: [SessionSeq(2)],
    }
    const events = [original, command, first, latest]
    const readEvents = vi.fn(async (start = 0, end = events.length) => events.slice(start, end))
    const reopened = { header, inheritedEventCount, readEvents }
    const state = events.reduce(applyEvent, initSnapshot(header, inheritedEventCount))

    expect(state.visible).toMatchObject([{ seq: 3, sources: [2], replaced: [2] }])
    await expect(readSessionSourceSpan(reopened, reference)).resolves.toBe('𠮷')
    expect(readEvents).toHaveBeenCalledExactlyOnceWith(0, 1)
    await expect(readSessionSourceSpan(reopened, { ...reference, span: { ...reference.span, seq: 3 } })).resolves.toBe('要')
    await expect(readSessionSourceSpan(reopened, { ...reference, span: { ...reference.span, seq: 1 } })).resolves.toBeUndefined()
  })

  it('checks the owning branch, creating metadata and version before reading', async () => {
    const readEvents = vi.fn(async () => [original])
    const reopened = { header, inheritedEventCount, readEvents }
    for (const differentKey of [
      { ...key, id: 'other-branch' },
      { ...key, version: key.version - 1 },
      { ...key, createdAt: key.createdAt + 1 },
      { ...key, inheritedEventCount: 0 },
    ]) {
      await expect(readSessionSourceSpan(reopened, { ...reference, session: differentKey })).resolves.toBeUndefined()
    }
    expect(readEvents).not.toHaveBeenCalled()
  })

  it('keeps missing, wrong-sequence, unavailable, and invalid block or range reads uncertain', async () => {
    const reopened = { header, inheritedEventCount, readEvents: vi.fn<Session['readEvents']>() }
    reopened.readEvents.mockResolvedValueOnce([]).mockResolvedValueOnce([command]).mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue([original])
    await expect(readSessionSourceSpan(reopened, reference)).resolves.toBeUndefined()
    await expect(readSessionSourceSpan(reopened, reference)).resolves.toBeUndefined()
    await expect(readSessionSourceSpan(reopened, reference)).resolves.toBeUndefined()
    await expect(readSessionSourceSpan(reopened, { ...reference, span: { ...reference.span, block: 1 } })).resolves.toBeUndefined()
    await expect(readSessionSourceSpan(reopened, { ...reference, span: { ...reference.span, end: 4 } })).resolves.toBeUndefined()
    await expect(readSessionSourceSpan(reopened, { ...reference, span: { ...reference.span, start: 3, end: 3 } })).resolves.toBe('')
  })

  it('replays a historical V2 JSONL log through DSH migration and reopens its verified V4 source', async () => {
    const cache = resolve('.cache')
    await mkdir(cache, { recursive: true })
    await using fixture = await mkdtempDisposable(join(cache, 'session-reopen-'))
    const id = SessionId('legacy-session')
    const directory = join(fixture.path, '_no-cwd', id)
    await mkdir(directory, { recursive: true })
    const legacyPath = join(directory, 'session.v2.jsonl')
    const rows = [
      { type: 'session', version: 2, id, createdAt: 42, isSeeded: false, delegationDepth: 0 },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      user(2, '旧𠮷版'),
      { type: 'request/header', data: { header: { config: { provider: 'fixture', model: 'fixture' }, system: '旧系统提示' }, reason: 'change' } },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const text = rows.map((row, index) => JSON.stringify(index === 0 ? row : { ...row, seq: index - 1, time: index })).join('\n') + '\n'
    await writeFile(legacyPath, text, 'utf8')

    const ctx = new Context()
    try {
      await ctx.plugin(jsonlPersistence, { root: fixture.path, compression: 'none' })
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      const projection = await ctx.sessionProjections.register({
        key: 'contaxis-replay-test',
        stateVersion: 1,
        stateSchema: snapshotSchema,
        init: initSnapshot,
        apply: applyEvent,
      })
      const data = await ctx.sessionData.open(id, { mode: 'write' })
      try {
        const session = Session.fromData(data, { mode: 'restore' })
        const events = await session.readEvents()
        const initial = initSnapshot(session.header, session.inheritedEventCount)
        const replayed = events.reduce(applyEvent, initial)
        const checkpoint = snapshotSchema.parse(JSON.parse(JSON.stringify(events.slice(0, 4).reduce(applyEvent, initial))))

        expect(session.header.version).toBe(SESSION_FORMAT_VERSION)
        expect(reconcileSnapshot(replayed, session)).toBe(replayed)
        expect(projection.stateOf(session)).toEqual(replayed)
        expect(events.slice(4).reduce(applyEvent, checkpoint)).toEqual(replayed)
        expect(replayed.visible).toEqual([expect.objectContaining({ role: 'system' }), expect.objectContaining({ role: 'user' })])
        const target = { session: replayed.key, span: { seq: replayed.visible[1].seq, block: 0, start: 1, end: 2 } }
        await expect(readSessionSourceSpan(session, target)).resolves.toBe('𠮷')
        await expect(readSessionSourceSpan(session, { ...target, session: { ...target.session, version: 2 } })).resolves.toBeUndefined()
      } finally {
        await data.close()
      }
      expect(await readFile(legacyPath, 'utf8')).toBe(text)
      const reopened = await ctx.sessionData.open(id, { mode: 'write' })
      try {
        const session = Session.fromData(reopened, { mode: 'restore' })
        const state = (await session.readEvents()).reduce(applyEvent, initSnapshot(session.header, session.inheritedEventCount))
        expect(reconcileSnapshot(state, session)).toBe(state)
        expect(projection.stateOf(session)).toEqual(state)
        expect(state.visible.map(({ role }) => role)).toEqual(['system', 'user'])
      } finally {
        await reopened.close()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
