import { describe, expect, it } from 'vitest'
import { proposedVerificationTargets, resumesVerification, verificationDependency } from '../../src/recovery/dependencies'
import type { DecisionSource, QuestionAnswer, QuestionEvidence, QuestionItem } from '../../src/session/decisions'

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
    expect(resumesVerification('继续。')).toBe(false)
    expect(resumesVerification('他说：“按刚才确认的方案继续验收。”')).toBe(false)
    expect(resumesVerification('If needed, resume verification using the same plan.')).toBe(false)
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
  })

  it('projects exact whole-instruction changes and keeps a withdrawal effective', () => {
    expect(verificationDependency([original])).toEqual({ kind: 'linked', targets: [linux], basis: [2] })
    expect(verificationDependency([original, correction])).toEqual({ kind: 'linked', targets: [windows], basis: [2, 8] })
    expect(verificationDependency([original, withdrawal])).toEqual({ kind: 'unlinked' })
    expect(verificationDependency([original, user(10, '原来的验收依据取消了，稍后再定。')])).toEqual({ kind: 'uncertain' })
  })

  it('previews only unambiguous declarations and proposed correction values', () => {
    expect(proposedVerificationTargets(original.text)).toEqual([linux])
    expect(proposedVerificationTargets(correction.text)).toEqual([windows])
    expect(proposedVerificationTargets(withdrawal.text)).toEqual([])
    expect(proposedVerificationTargets(`她说：“${original.text}”`)).toEqual([])
    expect(proposedVerificationTargets(`如果需要，${original.text}`)).toEqual([])
  })
})
