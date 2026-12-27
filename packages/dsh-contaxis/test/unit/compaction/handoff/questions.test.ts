import assert from 'node:assert/strict'
import { expect, it } from 'vitest'
import { compileHandoff, handoffSegments, packHandoff, verifyHandoff, type HandoffSource } from '../../../../src/compaction/handoff'
import type { QuestionItem } from '../../../../src/session/decisions'
import { canSeparateHandoffSources } from '../../../../src/context/assembly'
import { consolidateHandoffs, verifyHandoffHistory } from '../../../../src/compaction/consolidation'

const question: QuestionItem = {
  id: 'targets',
  question: 'Which platforms are appropriate for this rehearsal?',
  header: 'Verification',
  options: [{ label: 'Linux', description: 'Only on the local test runner' }, { label: 'Windows' }],
  multiSelect: true,
}

function pending(callSeq: number, seq: number, item = question): HandoffSource & { question: NonNullable<HandoffSource['question']> } {
  const callId = 'actual-call-' + callSeq
  const { multiSelect, ...rawItem } = item
  return {
    role: 'tool',
    block: 0,
    seq,
    turn: callSeq,
    toolName: 'ask_user_question',
    isError: false,
    text: JSON.stringify({ pending: true, callId, message: 'Continue independent work.' }),
    question: {
      form: 'pending',
      callSeq,
      callId,
      resultSeq: seq,
      arguments: JSON.stringify({ questions: [{ ...rawItem, multi_select: multiSelect }] }),
      questions: [item],
    },
  }
}

function answers(asked: ReturnType<typeof pending>, selected: string[], custom?: string) {
  const { id } = asked.question.questions[0]
  return {
    answers: [{ id, selected, custom }],
    questions: asked.question.questions.map((item) => ({
      ...item,
      answer: selected.length || custom ? { state: 'answered' as const, selected, custom } : { state: 'skipped' as const },
    })),
  }
}

function immediate(asked: ReturnType<typeof pending>, selected: string[], custom?: string): HandoffSource {
  const batch = answers(asked, selected, custom)
  return { ...asked, text: JSON.stringify({ answers: batch.answers }), question: { ...asked.question, form: 'immediate', questions: batch.questions } }
}

function late(asked: ReturnType<typeof pending>, seq: number, selected: string[]): HandoffSource {
  const batch = answers(asked, selected)
  return {
    seq,
    block: 0,
    turn: seq,
    role: 'user',
    text: JSON.stringify({
      kind: 'answer_to_pending_question',
      callId: asked.question.callId,
      tool: 'ask_user_question',
      questions: asked.question.questions,
      answers: batch.answers,
    }),
    question: { ...asked.question, form: 'late', questions: batch.questions },
  }
}

it('preserves verified choices, relevant option limits, custom answers and distinct questions and skips', () => {
  const first = immediate(pending(10, 11), ['Linux', 'Windows'], 'Also check 🧭 logs, but only locally.')
  const second = immediate(pending(20, 21, { ...question, question: 'Which platforms are required for the final report?' }), [])
  const handoff = compileHandoff({ sources: [first, second], required: [] })
  assert.ok(handoff)
  expect(handoff.manifest.schema).toBe('contaxis-handoff/4')
  expect(handoff.text).toContain('local test runner')
  expect(handoff.text).toContain('"Linux" (offered as "Only on the local test runner"), "Windows"')
  expect(handoff.text).toContain('Also check 🧭 logs, but only locally.')
  expect(handoff.text).toMatch(/Question #20 .* final report.*user skipped this question/u)
  expect(handoff.manifest.entries.map(({ kind }) => kind)).toEqual(['question', 'question'])
  expect(handoff.rawOutput[0].text).not.toContain('final report')
  expect(verifyHandoff(handoff.text, handoff.rawOutput, [first, second])).toEqual(handoff.manifest)
  const changed = immediate(
    pending(10, 11, { ...question, question: 'Which platforms are allowed after release?' }),
    ['Linux', 'Windows'],
    'Also check 🧭 logs, but only locally.'
  )
  expect(changed.text).toEqual(first.text)
  expect(verifyHandoff(handoff.text, handoff.rawOutput, [changed, second])).toBeUndefined()
  expect(compileHandoff({ sources: [first], required: [{ seq: first.seq, block: 0, start: 0, end: 1 }] })).toBeUndefined()
})

it('rebuilds a matched late reply from two original records and never interprets pasted JSON as admission', () => {
  const asked = pending(12, 13)
  const reply = late(asked, 36, ['Windows'])
  const compiled = compileHandoff({ sources: [asked, reply], required: [] })
  assert.ok(compiled)
  expect(compiled.text).toContain('late reply recorded at #36/0')
  expect(compiled.text).toContain('late user reply #36/0, original result #13')
  expect(compiled.text).not.toContain('awaiting a reply')
  expect(verifyHandoff(compiled.text, compiled.rawOutput, [asked, reply])).toEqual(compiled.manifest)
  const pasted = { ...reply, question: undefined }
  expect(compileHandoff({ sources: [asked, pasted], required: [] })?.text).toContain('awaiting a reply when the foreground wait ended')
  expect(verifyHandoff(compiled.text, compiled.rawOutput, [asked, pasted])).toBeUndefined()
  const separate = [asked, reply].map((item) => compileHandoff({ sources: [item], required: [] })!)
  const parts = separate.flatMap(({ manifest }, i) => handoffSegments(manifest).map((part) => ({ ...part, end: i + 1 })))
  expect(packHandoff([asked, reply], parts, 'pack')).toBeUndefined()
})

it('protects missing provenance and rejects mismatched answers and role', () => {
  const asked = pending(10, 11)
  const unverified = { ...asked, question: undefined }
  const invalid = immediate(asked, ['Mac'])
  for (const value of [unverified, invalid, { ...asked, role: 'assistant' as const }, { ...asked, text: '{"pending":true,"callId":"wrong"}' }]) {
    expect(compileHandoff({ sources: [value], required: [] })).toBeUndefined()
  }
  const ambiguous = immediate(pending(10, 11, { ...question, options: [{ label: 'Linux' }, { label: 'Linux' }] }), ['Linux'])
  expect(compileHandoff({ sources: [ambiguous], required: [] })).toBeUndefined()
})

it('protects a split pending call and upgrades an old opaque checkpoint only with original evidence', () => {
  const asked = pending(12, 13)
  const reply = late(asked, 36, ['Windows'])
  expect(canSeparateHandoffSources([asked], [reply])).toBe(false)
  expect(canSeparateHandoffSources([asked], [{ ...reply, question: undefined }])).toBe(true)
  const compiled = compileHandoff({ sources: [asked], required: [] })!
  const bareReference = Object.fromEntries(Object.entries(compiled.manifest.sources[0]).filter(([key]) => key !== 'question'))
  const legacyText = compiled.text.split('\n')[0] + '\nTool #13/0 (ask_user_question): result recorded; body available at source.'
  const legacy = {
    schema: 'contaxis-handoff/3',
    sources: [bareReference],
    entries: [{ kind: 'tool-status', spans: [{ seq: 13, block: 0, start: 0, end: 0 }] }],
    required: [],
    revisions: [],
    recipe: { layout: 'rebuild' },
  }
  expect(verifyHandoff(legacyText, JSON.stringify(legacy), [asked])).toEqual(legacy)
  const history = verifyHandoffHistory([{ seq: 30, sources: [asked], text: legacyText, rawOutput: JSON.stringify(legacy) }])
  assert.ok(history)
  const alternatives = [...consolidateHandoffs(history, [reply], 1)]
  expect(alternatives.map(({ kind }) => kind)).toEqual(['rebuild'])
  expect(alternatives[0].value.text).toContain('late reply recorded at #36/0')
  expect([...consolidateHandoffs(history, [], 1, [reply])]).toEqual([])
})
