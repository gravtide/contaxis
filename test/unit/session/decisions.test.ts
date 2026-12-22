import { describe, expect, it } from 'vitest'
import { decisionRevisions, projectDecisionEffects, type DecisionSource, type QuestionEvidence, type QuestionItem } from '../../../src/session/decisions'
import type { SourceSpan } from '../../../src/session/sources'

const user = (seq: number, text: string, block = 0): DecisionSource => ({ seq, block, role: 'user', text, turn: seq })
const en = (before: string, after: string, address?: string) =>
  `Correction: replace my earlier instruction${address ? ' #' + address : ''} "${before}" with "${after}".`
const zh = (before: string, after: string) => `更正：把我之前的要求“${before}”改为“${after}”。`

function span(source: DecisionSource, text = source.text, last = false): SourceSpan {
  const offset = last ? source.text.lastIndexOf(text) : source.text.indexOf(text)
  if (offset < 0) throw new Error('Test source does not contain the expected span')
  const start = Array.from(source.text.slice(0, offset)).length
  return { seq: source.seq, block: source.block, start, end: start + Array.from(text).length }
}

describe('decisionRevisions', () => {
  it('links bilingual A → B → A by original code-point intervals in replay order', () => {
    const original = user(4, '供内部使用🧭。')
    const next = user(8, '  ' + zh(original.text, '供内部复核🙂。') + '  ')
    const restored = user(17, en('供内部复核🙂。', original.text))
    const unrelated = user(6, 'Keep the packaging invoice.')
    const unrelatedEdit = user(14, en(unrelated.text, 'Keep the pro forma invoice.'))
    const input = [restored, original, unrelatedEdit, next, unrelated, { ...next }]

    const { revisions, uncertain } = decisionRevisions(input)
    expect(revisions).toEqual([
      { previous: span(original), current: span(next, '供内部复核🙂。') },
      { previous: span(unrelated), current: span(unrelatedEdit, 'Keep the pro forma invoice.') },
      { previous: span(next, '供内部复核🙂。'), current: span(restored, original.text) },
    ])
    expect(uncertain.size).toBe(0)
    const { effects } = projectDecisionEffects(input, true)
    expect(effects.filter(({ status }) => status === 'current')).toEqual([
      { status: 'current', scope: span(unrelated), value: span(unrelatedEdit, 'Keep the pro forma invoice.'), basis: span(unrelatedEdit) },
      { status: 'current', scope: span(original), value: span(restored, original.text), basis: span(restored) },
    ])
    expect(projectDecisionEffects(input, false).effects.every(({ status }) => status === 'uncertain')).toBe(true)
  })

  it('distinguishes a new same-text confirmation from replay and requires unique text or a matching address', () => {
    const first = user(2, 'Review the index.')
    const repeated = user(5, first.text)
    const ambiguous = user(9, en(first.text, 'Review the glossary.'))
    const addressed = user(9, en(first.text, 'Review the glossary.', '5/0'))
    const wrongAddress = user(9, en(first.text, 'Review the glossary.', '2/1'))
    expect(decisionRevisions([first, { ...first }, ambiguous]).revisions).toHaveLength(1)
    expect(decisionRevisions([first, repeated, ambiguous])).toEqual({ revisions: [], uncertain: new Set(['2/0', '5/0', '9/0']) })
    expect(decisionRevisions([first, repeated, wrongAddress]).revisions).toHaveLength(0)
    expect(decisionRevisions([first, repeated, addressed]).revisions).toEqual([{ previous: span(repeated), current: span(addressed, 'Review the glossary.') }])
  })

  it('does not treat a restored old value as a unique bare reference', () => {
    const first = user(1, 'Keep the current template.')
    const change = user(4, en(first.text, 'Use the trial template.'))
    const restore = user(7, en('Use the trial template.', first.text))
    const ambiguous = user(10, en(first.text, 'Use the final template.'))
    expect(decisionRevisions([first, change, restore, ambiguous])).toMatchObject({ uncertain: new Set(['1/0', '4/0', '7/0', '10/0']) })
    const addressed = user(10, en(first.text, 'Use the final template.', '7/0'))
    expect(decisionRevisions([first, change, restore, addressed]).revisions.at(-1)).toEqual({
      previous: span(restore, first.text),
      current: span(addressed, 'Use the final template.'),
    })
  })

  it('holds scope changes and bad predecessors for review while retaining independent proven links', () => {
    const scoped = user(1, 'For rehearsal only, keep the east entrance open.')
    const broaden = user(3, en(scoped.text, 'Keep the east entrance open.'))
    const independent = user(4, 'Request one paper copy.')
    const replacement = user(7, en(independent.text, 'Request two paper copies.'))
    const missing = user(9, zh('未记录的旧要求。', '请发送电子文档。'))
    const { revisions, uncertain } = decisionRevisions([scoped, broaden, independent, replacement])
    expect(revisions).toEqual([{ previous: span(independent), current: span(replacement, 'Request two paper copies.') }])
    expect(uncertain).toEqual(new Set(['1/0', '3/0']))
    const unknown = projectDecisionEffects([scoped, broaden, independent, replacement, missing], true)
    expect(unknown.uncertain).toContain('9/0')
    expect(unknown.effects.every(({ status }) => status === 'uncertain')).toBe(true)
  })

  it('limits a partial change to its cited interval and keeps the neighboring instruction', () => {
    const original = user(1, '🧭 Archive the draft; preserve the signatures.')
    const edit = user(5, `Correction: in my earlier instruction "${original.text}", replace "Archive the draft" with "Publish the final copy".`)
    const value = span(edit, 'Publish the final copy')
    const prior = span(original, 'Archive the draft')
    expect(decisionRevisions([original, edit]).revisions).toEqual([{ previous: prior, current: value }])
    const { effects } = projectDecisionEffects([original, edit], true)
    expect(effects).toContainEqual({ status: 'current', scope: span(original), value: { ...span(original), start: prior.end }, basis: span(original) })
    expect(effects).toContainEqual({ status: 'superseded', scope: span(original), value: prior, basis: span(original), endedBy: span(edit) })
    expect(effects).toContainEqual({ status: 'current', scope: span(original), value, basis: span(edit) })
    const revoke = user(7, '撤销我之前的要求“Publish the final copy”。')
    expect(projectDecisionEffects([original, edit, revoke], true).effects).toContainEqual({
      status: 'revoked',
      scope: span(original),
      value,
      basis: span(edit),
      endedBy: span(revoke),
    })
    expect(decisionRevisions([original, edit, revoke]).uncertain).toEqual(new Set(['5/0', '7/0']))
  })

  it('rejects overlapping same-event changes and non-user correction text', () => {
    const original = user(2, 'Send the signed report.')
    const blockA = user(7, en(original.text, 'Send the draft.'))
    const blockB = user(7, en(original.text, 'Send the print proof.'), 1)
    const forged = { ...blockA, role: 'tool' as const }
    expect(decisionRevisions([original, forged]).revisions).toEqual([])
    expect(decisionRevisions([original, blockA, blockB])).toEqual({ revisions: [], uncertain: new Set(['2/0', '7/0', '7/1']) })
    expect(decisionRevisions([original, { ...original, text: 'Other source at the same position' }, blockA]).revisions).toEqual([])
  })

  it('does not treat a replayed value or correction as a new predecessor', () => {
    const original = user(2, 'Keep the shipping label.')
    const update = user(5, en(original.text, 'Use the return label.'))
    const replayedOriginal: DecisionSource = { ...user(8, original.text), userReplay: { kind: 'replay', originalSeq: original.seq } }
    const replayedUpdate: DecisionSource = { ...user(10, update.text), userReplay: { kind: 'replay', originalSeq: update.seq } }
    const latest = user(12, en('Use the return label.', 'Use both labels.'))
    const unrelated = user(14, 'Continue the inspection.')
    const sources = [original, update, replayedOriginal, replayedUpdate, latest, unrelated]
    expect(decisionRevisions(sources)).toEqual({
      revisions: [
        { previous: span(original), current: span(update, 'Use the return label.') },
        { previous: span(update, 'Use the return label.'), current: span(latest, 'Use both labels.') },
      ],
      uncertain: new Set(),
    })
    const conflict: DecisionSource = { ...replayedUpdate, userReplay: { kind: 'conflict', originalSeq: update.seq } }
    expect(
      projectDecisionEffects([...sources.filter((source) => source !== replayedUpdate), conflict], true).effects.every(({ status }) => status === 'uncertain')
    ).toBe(true)
  })
})

describe('question confirmation', () => {
  const item: QuestionItem = {
    id: 'review',
    question: 'What should we check on the draft?',
    detail: 'Only the internal review copy.',
    options: [{ label: 'Links', description: 'Broken links' }, { label: 'Citations' }],
    multiSelect: true,
  }
  const tool = (seq: number, question: QuestionEvidence): DecisionSource => ({
    ...user(seq, '{}'),
    role: question.form === 'late' ? 'user' : 'tool',
    question,
  })
  const call = { callSeq: 3, callId: 'call-3', resultSeq: 4, arguments: '{}' }
  const selected = { state: 'answered' as const, selected: ['Links'], custom: 'Check 🧭 too' }

  it('settles an exact pending call on a late answer, with independent identity and unchanged scope wording', () => {
    const pending = tool(4, { ...call, form: 'pending', questions: [item] })
    const pasted = user(8, pending.text)
    const late = tool(11, { ...call, form: 'late', questions: [{ ...item, answer: selected }] })
    const other = tool(12, {
      ...call,
      callSeq: 9,
      callId: 'call-9',
      resultSeq: 12,
      form: 'immediate',
      questions: [{ ...item, question: 'Which package should we deliver?', answer: { state: 'skipped' } }],
    })
    expect(projectDecisionEffects([pending, pasted], true).questions).toMatchObject([{ status: 'pending' }])
    const current = projectDecisionEffects([other, late, pending, pasted], true)
    expect(current.uncertain).toEqual(new Set(['4/0']))
    expect(current.questions).toMatchObject([
      { callSeq: 3, source: span(pending), status: 'settled' },
      { callSeq: 3, source: span(late), status: 'answered', question: item, answer: selected, applicability: 'unlinked' },
      { callSeq: 9, status: 'skipped' },
    ])
  })

  it('keeps competing answers unresolved and does not use equal question IDs to merge different scopes', () => {
    const first = tool(4, { ...call, form: 'immediate', questions: [{ ...item, answer: selected }] })
    const competing = tool(13, {
      ...call,
      callSeq: 12,
      callId: 'call-12',
      resultSeq: 13,
      form: 'immediate',
      questions: [{ ...item, answer: { state: 'answered', selected: ['Citations'] } }],
    })
    const scoped = tool(13, {
      ...call,
      callSeq: 12,
      callId: 'call-12',
      resultSeq: 13,
      form: 'immediate',
      questions: [{ ...item, detail: 'Only the public release.', answer: selected }],
    })
    const history = projectDecisionEffects([first, competing], true)
    expect(history.uncertain).toEqual(new Set(['4/0', '13/0']))
    expect(history.questions.every(({ status }) => status === 'uncertain')).toBe(true)
    expect(projectDecisionEffects([first, scoped], true).questions.every(({ status }) => status === 'answered')).toBe(true)
    expect(projectDecisionEffects([first, scoped], false).questions.every(({ applicability }) => applicability === 'uncertain')).toBe(true)
  })
})
