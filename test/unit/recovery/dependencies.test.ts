import { describe, expect, it } from 'vitest'
import { proposedVerificationTargets, resumesVerification, verificationDependency } from '../../../src/recovery/dependencies'
import type { DecisionSource, QuestionAnswer, QuestionEvidence, QuestionItem } from '../../../src/session/decisions'

const user = (seq: number, text: string, turn = seq): DecisionSource => ({ seq, block: 0, role: 'user', text, turn })
const linux = { path: 'v7/linux/record.txt', first: 16, last: 16 }
const windows = { path: 'v8/windows/record.txt', first: 32, last: 33 }
const linuxAddress = '首次读取 v7/linux/record.txt 的第 16 行'
const windowsAddress = 'lines 32–33 of the first read of v8/windows/record.txt'
const original = user(2, `验收依据采用${linuxAddress}。`)
const replacement = `Use ${windowsAddress} as the verification basis.`
const correction = user(8, `更正：把我之前的要求“${original.text}”改为“${replacement}”。`)
const withdrawal = user(9, `撤销我之前的要求“${original.text}”。`)
const request = user(2, '请让我选择验收依据。', 1)
const item: QuestionItem = {
  id: 'fixture-topic',
  question: '用哪一项作为验收依据？',
  options: [linuxAddress, windowsAddress, '按样张'].map((label) => ({ label })),
}
const call = { callSeq: 4, callId: 'test-call', resultSeq: 5, arguments: '{}' }

function answer(selected: string[]): QuestionAnswer {
  return { state: 'answered', selected }
}

function question(seq: number, evidence: QuestionEvidence, turn = 1): DecisionSource {
  return {
    seq,
    block: 0,
    turn,
    text: 'Verified question or answer body',
    ...(evidence.form === 'late' ? { role: 'user' } : { role: 'tool', toolName: 'ask_user_question', isError: false }),
    question: evidence,
  }
}

function immediate(selected: QuestionAnswer, questionItem = item) {
  return question(5, { ...call, form: 'immediate', questions: [{ ...questionItem, answer: selected }] })
}

describe('verification dependencies', () => {
  it('recognizes a current request to resume the same confirmed verification', () => {
    expect(resumesVerification('按刚才确认的方案继续验收。')).toBe(true)
    expect(resumesVerification('Please resume verification using the previously agreed plan.')).toBe(true)
    expect(resumesVerification('Continue the acceptance review using the basis we just confirmed.')).toBe(true)
    expect(resumesVerification('回到验收，继续用之前选定的依据验收吧。')).toBe(true)
    expect(resumesVerification('Back to verification: let’s resume verification using the plan we agreed on earlier.')).toBe(true)
    expect(resumesVerification('继续。')).toBe(false)
    expect(resumesVerification('他说：“按刚才确认的方案继续验收。”')).toBe(false)
    expect(resumesVerification('If needed, resume verification using the same plan.')).toBe(false)
    expect(resumesVerification('Continue the acceptance review. We still have the basis we confirmed.')).toBe(false)
    expect(resumesVerification('按刚才确认的方案继续验收。只测新版。')).toBe(false)
    expect(resumesVerification('  > 按刚才确认的方案继续验收。')).toBe(false)
  })

  it('anchors an official selection to the user request in the same turn', () => {
    const chosen = immediate(answer([linuxAddress]))
    expect(verificationDependency([user(9, '临时插问，纸张尺寸是多少？'), chosen, request])).toEqual({
      kind: 'linked',
      targets: [linux],
      basis: [2, 4, 5],
    })
    expect(verificationDependency([chosen, { ...request, turn: 2 }])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([request, immediate(answer(['按样张']))])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([request, immediate({ state: 'skipped' })])).toEqual({ kind: 'unlinked' })
    const directEnglish = { ...request, text: 'Ask me which source to use as the verification basis.' }
    const englishItem = { ...item, question: 'Which evidence should be used as the basis for verification?' }
    expect(verificationDependency([directEnglish, immediate(answer([windowsAddress]), englishItem)])).toEqual({
      kind: 'linked',
      targets: [windows],
      basis: [2, 4, 5],
    })
  })

  it('projects exact whole-instruction changes and keeps a withdrawal effective', () => {
    expect(verificationDependency([original])).toEqual({ kind: 'linked', targets: [linux], basis: [2] })
    expect(verificationDependency([original, correction])).toEqual({ kind: 'linked', targets: [windows], basis: [2, 8] })
    expect(verificationDependency([original, withdrawal])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([original, user(10, '原来的验收依据取消了，稍后再定。')])).toEqual({ kind: 'unlinked' })
  })

  it('previews only unambiguous declarations and proposed correction values', () => {
    expect(proposedVerificationTargets(original.text)).toEqual([linux])
    expect(proposedVerificationTargets(correction.text)).toEqual([windows])
    expect(proposedVerificationTargets(withdrawal.text)).toEqual([])
    expect(proposedVerificationTargets(`她说：“${original.text}”`)).toEqual([])
    expect(proposedVerificationTargets(`如果需要，${original.text}`)).toEqual([])
    expect(proposedVerificationTargets('改选验收依据，请再让我选择一次。')).toEqual([])
    expect(proposedVerificationTargets('原来的验收依据取消了，稍后再定。')).toEqual([])
  })

  it('keeps only the selected items from a multi-select question and ignores independent questions', () => {
    const paper = { id: 'paper', question: '纸张选什么尺寸？', options: [{ label: 'A4' }, { label: 'A5' }], answer: answer(['A4']) }
    const selected = question(5, {
      ...call,
      form: 'immediate',
      questions: [paper, { ...item, multiSelect: true, answer: answer([linuxAddress, windowsAddress]) }],
    })
    expect(verificationDependency([request, selected])).toEqual({ kind: 'linked', targets: [linux, windows], basis: [2, 4, 5] })
    const otherBasis = { ...item, id: 'other-basis', question: '验收依据应该选哪项？', answer: answer([windowsAddress]) }
    const ambiguous = question(5, { ...call, form: 'immediate', questions: [{ ...item, answer: answer([linuxAddress]) }, otherBasis] })
    expect(verificationDependency([request, ambiguous])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, immediate(answer([linuxAddress, windowsAddress]))])).toEqual({ kind: 'uncertain' })
  })

  it('binds one explicit combination of recorded ranges in a declaration or an option', () => {
    const combination = `${linuxAddress}、${windowsAddress}`
    const declared = user(2, `本次验收以${combination}为准。`)
    expect(proposedVerificationTargets(declared.text)).toEqual([linux, windows])
    expect(verificationDependency([declared])).toEqual({ kind: 'linked', targets: [linux, windows], basis: [2] })
    expect(verificationDependency([request, immediate(answer([combination]), { ...item, options: [{ label: combination }] })])).toEqual({
      kind: 'linked',
      targets: [linux, windows],
      basis: [2, 4, 5],
    })
  })

  it('keeps a pending or qualified choice uncertain and ignores unaffiliated content', () => {
    const pending = question(5, { ...call, form: 'pending', questions: [item] })
    expect(verificationDependency([request, pending])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, user(3, '再说说纸张尺寸。', 1), immediate(answer([linuxAddress]))])).toEqual({ kind: 'unlinked' })
    const suggestedByAssistant = { ...request, role: 'assistant' as const }
    expect(verificationDependency([suggestedByAssistant, immediate(answer([linuxAddress]))])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([request, immediate(answer([linuxAddress]), { ...item, question: '你想看哪个示例？' })])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([request, immediate(answer([linuxAddress]), { ...item, detail: '只在试印阶段使用。' })])).toEqual({ kind: 'uncertain' })
    expect(
      verificationDependency([request, immediate(answer([linuxAddress]), { ...item, options: [{ label: linuxAddress, description: '若新版未到。' }] })])
    ).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, immediate({ ...answer([linuxAddress]), custom: '仅限预览' } as QuestionAnswer)])).toEqual({ kind: 'uncertain' })
    expect(
      verificationDependency([request, immediate(answer([linuxAddress]), { ...item, options: [{ label: linuxAddress }, { label: linuxAddress }] })])
    ).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, immediate(answer([windowsAddress]), { ...item, options: [{ label: linuxAddress }] })])).toEqual({
      kind: 'uncertain',
    })
  })

  it('binds a verified late answer to its original call only within the unchanged scope', () => {
    const pending = question(5, { ...call, form: 'pending', questions: [item] })
    const late = question(12, { ...call, form: 'late', questions: [{ ...item, answer: answer([linuxAddress]) }] }, 3)
    expect(verificationDependency([late, user(7, '临时插问，纸张尺寸是多少？'), pending, request])).toEqual({
      kind: 'linked',
      targets: [linux],
      basis: [2, 4, 5, 12],
    })
    expect(verificationDependency([request, late])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([request, pending, user(7, '进入下一验收阶段。'), late])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, pending, user(7, '原来的验收依据取消了，稍后再定。'), late])).toEqual({ kind: 'uncertain' })
    const unrelated = question(5, { ...call, form: 'pending', questions: [{ ...item, id: 'other', question: '纸张选什么尺寸？' }] })
    expect(verificationDependency([request, unrelated, late])).toEqual({ kind: 'uncertain' })
  })

  it('binds an explicitly requested re-selection and rejects unlinked or ambiguous alternatives', () => {
    const initial = immediate(answer([linuxAddress]))
    const pickAgain = user(8, '改选验收依据，请再让我选择一次。', 3)
    const nextCall = { callSeq: 10, callId: 'second-call', resultSeq: 11, arguments: '{}' }
    const next = question(11, { ...nextCall, form: 'immediate', questions: [{ ...item, answer: answer([windowsAddress]) }] }, 3)
    expect(verificationDependency([request, initial, pickAgain, next])).toEqual({ kind: 'linked', targets: [windows], basis: [2, 4, 5, 8, 10, 11] })
    expect(verificationDependency([original, pickAgain, next])).toEqual({ kind: 'linked', targets: [windows], basis: [2, 8, 10, 11] })
    expect(verificationDependency([request, initial, { ...pickAgain, text: request.text }, next])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, { ...pickAgain, text: '如果需要，改选验收依据。' }, next])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, pickAgain])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, pickAgain, { ...next, turn: 4 }])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, user(7, '进入下一验收阶段。'), pickAgain, next])).toEqual({ kind: 'uncertain' })
    const skipped = question(11, { ...nextCall, form: 'immediate', questions: [{ ...item, answer: { state: 'skipped' } }] }, 3)
    expect(verificationDependency([request, initial, pickAgain, skipped])).toEqual({ kind: 'uncertain' })
  })

  it('cancels one confirmed choice while tentative or ambiguous changes remain unresolved', () => {
    const initial = immediate(answer([linuxAddress]))
    const cancel = user(8, '原来的验收依据取消了，稍后再定。')
    expect(verificationDependency([request, initial, cancel])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([request, initial, { ...cancel, text: '原来的验收依据可能要调整，先暂停。' }])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, { ...cancel, text: '如果取消原来的验收依据，就稍后再定。' }])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, { ...cancel, text: `同事说：“${cancel.text}”` }])).toEqual({
      kind: 'linked',
      targets: [linux],
      basis: [2, 4, 5],
    })
    expect(verificationDependency([request, initial, user(7, replacement), cancel])).toEqual({ kind: 'uncertain' })
    expect(verificationDependency([request, initial, cancel, user(9, replacement)])).toEqual({ kind: 'linked', targets: [windows], basis: [9] })
    expect(verificationDependency([request, initial, { ...cancel, text: '    ' + cancel.text }])).toEqual({
      kind: 'linked',
      targets: [linux],
      basis: [2, 4, 5],
    })
  })

  it('preserves correction history by original events and declines historical use as fresh authorization', () => {
    const secondCorrection = user(13, `Correction: replace my earlier instruction "${replacement}" with "${original.text}".`)
    const history = user(11, `${linuxAddress}原文是什么？`)
    const replay = { ...user(15, original.text), userReplay: { kind: 'replay' as const, originalSeq: original.seq } }
    expect(verificationDependency([original, correction, history, replay])).toEqual({ kind: 'linked', targets: [windows], basis: [2, 8] })
    expect(verificationDependency([original, correction, history, secondCorrection, replay])).toEqual({ kind: 'linked', targets: [linux], basis: [2, 8, 13] })
    expect(verificationDependency([original, withdrawal, history, replay])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([original, correction, { ...replay, userReplay: { ...replay.userReplay, kind: 'conflict' } }])).toEqual({ kind: 'uncertain' })
  })

  it('projects precise partial replacements and holds changes to applicability', () => {
    const partial = user(8, `更正：在我之前的要求“${original.text}”中，把“第 16 行”改为“第 19 行”。`)
    expect(proposedVerificationTargets(partial.text)).toEqual([{ ...linux, first: 19, last: 19 }])
    expect(verificationDependency([original, partial])).toEqual({ kind: 'linked', targets: [{ ...linux, first: 19, last: 19 }], basis: [2, 8] })
    const broaden = user(8, `更正：把我之前的要求“${original.text}”改为“仅用于初验，${original.text}”。`)
    expect(proposedVerificationTargets(broaden.text)).toEqual([])
    expect(verificationDependency([original, broaden])).toEqual({ kind: 'uncertain' })
  })
})
