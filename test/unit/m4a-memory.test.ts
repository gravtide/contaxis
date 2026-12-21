import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { readLineIntents } from '../../src/context/retention'
import { formDecisionMemory, formMemory } from '../../src/memory/formation'
import { activeMemoryReasons, addMemoryReason, endMemoryReason, recordMemoryUse } from '../../src/memory/obligations'
import { rankMemory } from '../../src/memory/selection'
import type { DecisionSource } from '../../src/session/decisions'
import type { SessionKey } from '../../src/session/sources'

const session: SessionKey = { id: 's', version: 4, createdAt: 1, inheritedEventCount: 0, isSeeded: false }
const span = (seq: number) => ({ seq, block: 0, start: 0, end: 6 })
const source = (seq: number) => ({ session, span: span(seq) })
const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

it('keeps independent reasons with source and exclusive release evidence', () => {
  const a = source(10)
  const pin = { kind: 'retention', duty: 'verbatim', since: 20, basis: span(20) } as const
  const failure = { kind: 'counterevidence', duty: 'recoverable', since: 10, basis: span(10) } as const
  const first = addMemoryReason([], a, failure)
  const both = addMemoryReason(first, a, pin)
  expect(addMemoryReason(both, a, pin)).toBe(both)
  const after = endMemoryReason(both, a, pin, { at: 25, basis: span(25) })
  expect(activeMemoryReasons(after[0], 24)).toHaveLength(2)
  expect(activeMemoryReasons(after[0], 25)).toEqual([failure])
  expect(after[0].reasons[1].ended).toEqual({ at: 25, basis: span(25) })
})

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

it('keeps distinct confirmed questions sharing one source and records limits, structured blockers and failure evidence', () => {
  const tool = { seq: 11, block: 0, turn: 1, role: 'tool', text: 'actual answer', isError: false } as const
  const choice = { state: 'answered', selected: ['A'] } as const
  const questions: DecisionSource = {
    ...tool,
    question: {
      form: 'immediate',
      callSeq: 10,
      callId: 'choice',
      resultSeq: 11,
      arguments: '{}',
      questions: [
        { id: 'layout', question: 'Layout?', answer: choice },
        { id: 'platform', question: 'Platform?', answer: choice },
        { id: 'note', question: 'Notes?', answer: { state: 'skipped' } },
      ],
    },
  }
  const [entry] = formDecisionMemory(session, [questions], true)
  expect(entry.reasons.map(({ subject }) => subject)).toEqual(['[10,"layout"]', '[10,"platform"]'])
  expect(formMemory(session, { ...tool, role: 'user', text: 'Only for this trial, keep the red sample.' })[0].reasons[0].kind).toBe('limitation')
  expect(formMemory(session, { ...tool, toolName: 'verify', text: 'job=frontdesk; status=pending' })[0].reasons[0].kind).toBe('unresolved')
  const log = '<path>/fixture/run.txt</path>\n<type>file</type>\n<content>\n1: result FAIL\n2: status idle\n\n(End of file - total 2 lines)\n</content>'
  const [failed] = formMemory(session, { ...tool, toolName: 'read', text: log })
  expect(failed.reasons[0].kind).toBe('counterevidence')
  expect(Array.from(log).slice(failed.source.span.start, failed.source.span.end).join('')).toBe('1: result FAIL')
})

it('distinguishes real narrow authority, quoted text, and uncertain ranges', () => {
  const english = 'Keep line 16 of the first read of record.txt verbatim for later comparison.'
  expect(readLineIntents(user(english))).toEqual([{ kind: 'retain', line: 16, path: 'record.txt', block: 0 }])
  expect(readLineIntents(user('请保留首次读取 record.txt 的第16行原文用于后续对照。'))).toMatchObject([{ kind: 'retain', line: 16, path: 'record.txt' }])
  expect(readLineIntents(user('Release the retention for line 16 of the first read of record.txt.'))).toMatchObject([{ kind: 'release' }])
  expect(readLineIntents(user('> ' + english))).toEqual([])
  expect(readLineIntents(user('Keep lines 16 or 17 of the first read of record.txt.'))).toEqual([{ kind: 'uncertain' }])
  expect(readLineIntents(user('Keep line 16 or 17 of the first read of record.txt.'))).toEqual([{ kind: 'uncertain' }])
})
