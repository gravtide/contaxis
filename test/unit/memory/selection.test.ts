import { expect, it } from 'vitest'
import { recordMemoryUse } from '../../../src/memory/obligations'
import { rankMemory } from '../../../src/memory/selection'
import type { SessionKey } from '../../../src/session/sources'

const session: SessionKey = { id: 's', version: 4, createdAt: 1, inheritedEventCount: 0, isSeeded: false }
const span = (seq: number) => ({ seq, block: 0, start: 0, end: 6 })
const source = (seq: number) => ({ session, span: span(seq) })

it('ranks equal lexical coverage by verified independent use and exposes exact current gaps', () => {
  const old = { source: source(80), reasons: [{ kind: 'counterevidence', duty: 'recoverable', since: 80, basis: span(80) }] } as const
  const recent = { source: source(410), reasons: [{ kind: 'unresolved', duty: 'recoverable', since: 410, basis: span(410) }] } as const
  const entries = [old, recent]
  const rank = (values: typeof entries | ReturnType<typeof recordMemoryUse>, at: number) =>
    rankMemory(
      values.map((entry, i) => ({ entry, text: i ? '西馆验收' : '双列样张 双列样张', recoverable: true })),
      {
        at,
        session,
        query: '双列西馆',
        visible: [source(80)],
      }
    )
  expect(rank(entries, 700).map(({ age }) => age)).toEqual([290, 620])
  expect(rank(entries, 700).map(({ coverage }) => coverage)).toEqual([1 / 3, 1 / 3])
  expect(recordMemoryUse(entries, old.source, { session, basis: span(720), kind: 'delivery' })).toBe(entries)
  expect(recordMemoryUse(entries, old.source, { session, basis: span(720), kind: 'query' })).toBe(entries)
  const used = recordMemoryUse(entries, old.source, { session, basis: span(720), kind: 'reference' })
  expect(recordMemoryUse(used, old.source, { session, basis: span(720), kind: 'reference' })).toBe(used)
  expect(rank(used, 750).map(({ idle }) => idle)).toEqual([30, 340])
  expect(rank(used, 750)[0].missing).toEqual([])
})
