import assert from 'node:assert/strict'
import { expect, it, vi } from 'vitest'
import { consolidateHandoffs, crossesQuestionAnchor, verifyHandoffHistory, type HistoricalHandoff } from '../../../src/compaction/consolidation'
import { compileHandoff, parseHandoffManifest, verifyHandoff, type CompiledHandoff, type HandoffSource } from '../../../src/compaction/handoff'
import type { SafeCut } from '../../../src/compaction/selection'
import { assembleCapacityCut, canSeparateHandoffSources } from '../../../src/context/assembly'
import type { SourceSpan } from '../../../src/session/sources'

function user(seq: number, text: string): HandoffSource {
  return { seq, block: 0, turn: seq, role: 'user', text }
}

function report(seq: number, text: string, toolName = 'runner_status'): HandoffSource {
  return { seq, block: 0, turn: seq, role: 'tool', toolName, isError: false, text }
}

function checkpoint(seq: number, sources: readonly HandoffSource[], required: readonly SourceSpan[] = []): HistoricalHandoff {
  const value = compileHandoff({ sources, required })
  assert.ok(value)
  return { seq, sources, text: value.text, rawOutput: value.rawOutput }
}

function verified(history: readonly HistoricalHandoff[]) {
  const value = verifyHandoffHistory(history)
  assert.ok(value)
  return value
}

function checkReplay(value: CompiledHandoff, sources: readonly HandoffSource[]) {
  expect(verifyHandoff(value.text, value.rawOutput, sources)).toEqual(value.manifest)
  expect(verifyHandoff(value.text + '\n', value.rawOutput, sources)).toBeUndefined()
  expect(value.manifest.sources.map(({ seq, block }) => [seq, block])).toEqual(sources.map(({ seq, block }) => [seq, block]))
}

it('appends, preserves segment text verbatim, or drops repeated headers across many adopted checkpoints', () => {
  const wording = 'Only run smoke tests while the trial flag is set.'
  const first = checkpoint(17, [user(2, wording), { ...user(4, 'The Windows runner is still unavailable.'), role: 'assistant' }])
  const second = checkpoint(41, [user(22, wording), report(34, 'status=FAIL target=windows build=v2.8.2')])
  const fresh = [user(51, 'Also keep the deployment gate disabled.'), report(56, 'status=PENDING target=signing build=v2.8.2')]
  const candidates = [...consolidateHandoffs(verified([first, second]), fresh, 2)]
  expect(candidates.map(({ kind }) => kind)).toEqual(['append', 'pack', 'combine'])
  const [appended, packed, combined] = candidates.map(({ value }) => value)
  expect(packed.text).toBe([first.text, second.text, appended.text].join('\n'))
  expect(combined.text.match(/Historical handoff/gu)).toHaveLength(1)
  expect(combined.text.match(/Only run smoke tests while the trial flag is set\./gu)).toHaveLength(2)
  expect(combined.text).toContain('status=FAIL target=windows build=v2.8.2')
  const sources = [...first.sources, ...second.sources, ...fresh]
  checkReplay(appended, fresh)
  checkReplay(packed, sources)
  checkReplay(combined, sources)

  const persisted = { seq: 72, text: combined.text, rawOutput: combined.rawOutput[0].text, sources }
  const newest = [user(80, 'Review the existing runner report before touching release settings.')]
  const next = [...consolidateHandoffs(verified([persisted]), newest, 1)]
  expect(next.find(({ kind }) => kind === 'pack')?.value.text).toBe([persisted.text, next[0].value.text].join('\n'))
  const merged = next.find(({ kind }) => kind === 'combine')!.value
  expect(parseHandoffManifest(merged.rawOutput)?.sources).toHaveLength(sources.length + newest.length)
  expect(merged.rawOutput[0].text).not.toContain(wording)
  expect(merged.text.match(/Historical handoff/gu)).toHaveLength(1)
  checkReplay(merged, [...sources, ...newest])
})

it('rebuilds across a unique explicit correction and preserves protected or unrelated requirements', () => {
  const old = user(4, 'Only permit IPv6 on the development runner.')
  const other = user(6, '验收前保留签名检查，生产机配置暂勿改动。')
  const first = checkpoint(15, [old, other])
  const second = checkpoint(39, [user(24, 'Temporary debug logging is permitted in local runs.')])
  const correction = user(43, `Correction: replace my earlier instruction "${old.text}" with "Permit IPv6 on the test runners."`)
  const sources = [...first.sources, ...second.sources, correction]
  const choices = [...consolidateHandoffs(verified([first, second]), [correction], 2)]
  expect(choices.map(({ kind }) => kind)).toEqual(['rebuild', 'compact'])
  expect(choices[0].value.text).toContain('User #4/0 (superseded by #43/0)')
  expect(choices[1].value.text).not.toContain('User #4/0')
  expect(choices[1].value.text).toContain(other.text)
  expect(choices[1].value.text).toContain(second.sources[0].text)
  expect(choices[1].value.manifest.revisions).toMatchObject([{ previous: { seq: old.seq }, current: { seq: correction.seq } }])
  choices.forEach(({ value }) => checkReplay(value, sources))

  const lock = { seq: old.seq, block: 0, start: 0, end: 11 }
  const locked = verified([checkpoint(first.seq, first.sources, [lock]), second])
  const protectedChoices = [...consolidateHandoffs(locked, [correction], 2)]
  expect(protectedChoices.map(({ kind }) => kind)).toEqual(['rebuild'])
  expect(protectedChoices[0].value.manifest.required).toEqual([lock])
  expect([...consolidateHandoffs(locked, [], 2, [correction])]).toEqual([])
})

it('keeps reassertions and conflicting corrections unresolved', () => {
  const old = user(3, 'Keep the production feature gate disabled.')
  const repeated = user(25, old.text)
  const correction = (seq: number, replacement: string) => user(seq, `Correction: replace my earlier instruction "${old.text}" with "${replacement}"`)
  const first = checkpoint(14, [old])
  const second = checkpoint(34, [repeated])
  const later = correction(45, 'Allow the gate on one test deployment.')
  const possibilities = [...consolidateHandoffs(verified([first, second]), [later], 2)]
  expect(possibilities.map(({ kind }) => kind)).toEqual(['rebuild'])
  const merged = possibilities[0].value
  expect(merged.text).toContain('User #3/0')
  expect(merged.text).toContain('User #25/0')
  expect(merged.text).toContain('revision target unverified')
  expect(merged.manifest.revisions).toEqual([])

  const conflicting = correction(49, 'Enable the gate for the canary only.')
  const prior = checkpoint(48, [old, later])
  const choices = [...consolidateHandoffs(verified([prior]), [conflicting], 1)]
  expect(choices.map(({ kind }) => kind)).toEqual(['rebuild'])
  const { value } = choices[0]
  expect(value.text).toContain('User #3/0')
  expect(value.text).toContain(later.text.replace(/"/gu, '\\"'))
  expect(value.text).toContain(conflicting.text.replace(/"/gu, '\\"'))
  expect(value.text.match(/revision target unverified/gu)).toHaveLength(3)
  expect(value.text).not.toContain('confirmed value')
  expect('effects' in value.manifest && value.manifest.effects.every(({ status }) => status === 'uncertain')).toBe(true)
  checkReplay(value, [old, later, conflicting])
})

it('compacts only pending records with one later terminal report for the same job and scope', () => {
  const open = report(4, 'status=PENDING job=verification-52 build=v3.8.4 target=linux')
  const unresolved = report(6, 'status=PENDING job=verification-52 build=v3.8.4 target=macos')
  const large = report(
    21,
    [
      '<path>./artifacts/diagnostics.log</path>',
      '<type>file</type>',
      '<content>',
      ...Array.from({ length: 128 }, (_, index) => `${index + 1}: ${index === 47 ? 'status=FAIL test=smoke build=v3.8.4' : 'Poll marker'}`),
      '',
      '(End of file - total 128 lines)',
      '</content>',
    ].join('\n'),
    'read'
  )
  const history = verified([checkpoint(15, [open, unresolved]), checkpoint(29, [large])])
  const terminal = report(32, 'job=verification-52; status=COMPLETE; target=linux; build=v3.8.4')
  const fromDifferentTool = report(35, 'status=COMPLETE job=verification-52 build=v3.8.4 target=macos', 'other_runner')
  const newest = [terminal, fromDifferentTool]
  const choices = [...consolidateHandoffs(history, newest, 2)]
  const compacted = choices.find(({ kind }) => kind === 'compact')!.value
  expect(compacted.text).not.toContain('Tool #4/0')
  expect(compacted.text).toContain(unresolved.text)
  expect(compacted.text).toContain(terminal.text)
  expect(compacted.text).toContain('line 48 reports status=FAIL test=smoke build=v3.8.4')
  expect(compacted.text).not.toContain('Poll marker')
  checkReplay(compacted, [open, unresolved, large, ...newest])
  const conflict = report(36, 'job=verification-52 status=FAIL target=linux build=v3.8.4')
  expect([...consolidateHandoffs(history, [...newest, conflict], 2)].some(({ kind }) => kind === 'compact')).toBe(false)
})

it('applies a partial replacement and withdrawal while retaining the original neighboring requirement', () => {
  const original = user(6, '🧪 Archive the test draft; keep the checksum ledger.')
  const edit = user(16, `Correction: in my earlier instruction "${original.text}", replace "Archive the test draft" with "Publish the reviewed test report".`)
  const withdraw = user(21, '撤销我之前的要求“Publish the reviewed test report”。')
  expect(canSeparateHandoffSources([original], [edit, withdraw])).toBe(false)
  expect(canSeparateHandoffSources([original, edit], [withdraw])).toBe(false)
  const history = verified([checkpoint(9, [original]), checkpoint(19, [edit])])
  const alternatives = [...consolidateHandoffs(history, [withdraw], 2)]
  expect(alternatives.map(({ kind }) => kind)).toEqual(['rebuild'])
  const { value } = alternatives[0]
  expect(value.text).toContain('value [2,24) "Archive the test draft" superseded by #16/0')
  expect(value.text).toContain('"; keep the checksum ledger."')
  expect(value.text).toContain('"Publish the reviewed test report" revoked by #21/0')
  expect(value.text).toContain('withdraws #16/0')
  expect(value.text).not.toContain('revision target unverified')
  const { manifest } = value
  assert.ok('effects' in manifest)
  expect(manifest.effects).toContainEqual(expect.objectContaining({ status: 'revoked', value: manifest.revisions[0].current }))
  expect(manifest.effects.some(({ status, value }) => status === 'current' && value.seq === original.seq && value.start === 24)).toBe(true)
  const tampered = { ...manifest, effects: manifest.effects.filter(({ status }) => status !== 'revoked') }
  expect(verifyHandoff(value.text, JSON.stringify(tampered), [original, edit, withdraw])).toBeUndefined()
  checkReplay(value, [original, edit, withdraw])
})

it('rejects an altered history or conflicting sources before laying out alternatives', () => {
  const old = checkpoint(12, [user(1, 'Publish only after review.')])
  const changed = { ...old, sources: [user(1, 'Publish after build.')] }
  expect(verifyHandoffHistory([changed])).toBeUndefined()
  expect(verifyHandoffHistory([old, { ...old, seq: 15 }])).toBeUndefined()
  expect([...consolidateHandoffs(verified([old]), old.sources, 1)]).toEqual([])
})

it('prices an append against its actual exit range and tries tighter layouts at the same cut before expanding', async () => {
  const history = [checkpoint(17, [user(2, 'First requirement.')]), checkpoint(41, [user(18, 'Second requirement.')])]
  const fresh = [user(53, 'Report the build state and wait for review.')]
  const sources = vi.fn(async () => fresh)
  const validateCut = vi.fn(async () => true)
  const priceHandoff = vi.fn((text: string) => 45 + (text.match(/Historical handoff/gu)?.length ?? 0) * 35)
  const cuts: SafeCut[] = [
    { kind: 'user-turn', startSeq: 17, endSeq: 53, removed: [17, 41, 53], retained: [0, 74] },
    { kind: 'user-turn', startSeq: 17, endSeq: 74, removed: [17, 41, 53, 74], retained: [0] },
  ]
  const input = {
    budget: { B: 650, U: 550, fixedTokens: 30, inputTokens: 580 },
    pressure: { kind: 'evaluate' as const, hard: false, growth: 10, limits: [500] },
    history,
    cuts,
    prices: new Map([
      [0, 30],
      [17, 60],
      [41, 60],
      [53, 230],
      [74, 193],
    ]),
    signal: new AbortController().signal,
    readSources: sources,
    validateCut,
    priceHandoff,
    isCurrent: () => true,
  }
  const append = await assembleCapacityCut(input)
  expect(append).toMatchObject({ kind: 'selected', cut: { startSeq: 53, endSeq: 53, removed: [53], retained: [0, 17, 41, 74] }, savedTokens: 150 })
  expect(sources).toHaveBeenCalledOnce()
  expect(validateCut).toHaveBeenCalledOnce()
  expect(priceHandoff).toHaveBeenCalledOnce()

  sources.mockClear()
  priceHandoff.mockClear()
  const tighter = await assembleCapacityCut({ ...input, pressure: { ...input.pressure, limits: [320, 500] } })
  expect(tighter).toMatchObject({ kind: 'selected', cut: cuts[0], limit: 320, savedTokens: 270 })
  expect(tighter.kind === 'selected' && tighter.candidate.value.text.match(/Historical handoff/gu)).toHaveLength(1)
  expect(sources).toHaveBeenCalledOnce()
  expect(priceHandoff).toHaveBeenCalledTimes(3)
})

it('reads only an uncached suffix when a bigger cut is needed and validates both actual layouts', async () => {
  const history = [checkpoint(17, [user(4, 'Keep interactive prompts available.')])]
  const smaller: SafeCut = { kind: 'user-turn', startSeq: 17, endSeq: 31, removed: [17, 31], retained: [0, 52, 83] }
  const larger: SafeCut = { ...smaller, endSeq: 52, removed: [17, 31, 52], retained: [0, 83] }
  const readSources = vi.fn(async (cut: SafeCut) => cut.removed.map((seq) => user(seq, `Continue validating target ${seq}.`)))
  const validateCut = vi.fn(async (cut: SafeCut) => cut.startSeq === 17)
  const selected = await assembleCapacityCut({
    budget: { B: 550, U: 570, fixedTokens: 30, inputTokens: 600 },
    pressure: { kind: 'evaluate', hard: true, growth: 10, limits: [400] },
    history,
    cuts: [smaller, larger],
    prices: new Map([
      [0, 30],
      [17, 70],
      [31, 90],
      [52, 170],
      [83, 240],
    ]),
    signal: new AbortController().signal,
    readSources,
    validateCut,
    priceHandoff: () => 100,
    isCurrent: () => true,
  })
  expect(selected).toMatchObject({ kind: 'selected', cut: larger, savedTokens: 230 })
  expect(readSources.mock.calls.map(([cut]) => cut.removed)).toEqual([[31], [52]])
  expect(validateCut.mock.calls.map(([cut]) => cut.removed)).toEqual([[31], [17, 31], [31, 52], [17, 31, 52]])
})

const anchorQuestion = { id: 'layout', question: 'Which layout should be used for this print job?', options: [{ label: 'One' }, { label: 'Two' }] }
const anchorArguments = JSON.stringify({ questions: [anchorQuestion] })

function pendingQuestion(resultSeq: number, callId = 'layout-call'): HandoffSource {
  return {
    seq: resultSeq,
    block: 0,
    turn: 1,
    role: 'tool',
    toolName: 'ask_user_question',
    isError: false,
    text: JSON.stringify({ pending: true, callId, message: 'awaiting a reply' }),
    question: { callSeq: resultSeq - 2, callId, arguments: anchorArguments, resultSeq, form: 'pending', questions: [anchorQuestion] },
  }
}

function lateReply(seq: number, resultSeq: number, callId = 'layout-call'): HandoffSource {
  return {
    seq,
    block: 0,
    turn: 2,
    role: 'user',
    text: JSON.stringify({
      kind: 'answer_to_pending_question',
      tool: 'ask_user_question',
      callId,
      questions: [anchorQuestion],
      answers: [{ id: 'layout', selected: ['One'] }],
    }),
    question: {
      callSeq: resultSeq - 2,
      callId,
      arguments: anchorArguments,
      resultSeq,
      form: 'late',
      questions: [{ ...anchorQuestion, answer: { state: 'answered', selected: ['One'] } }],
    },
  }
}

it('refuses a late reply whose verified pending anchor stays outside the exiting range', () => {
  const reply = lateReply(40, 12)
  const surface = new Set([12, 40])
  // Pending and reply both exit together.
  expect(crossesQuestionAnchor([pendingQuestion(12), reply], [], surface, new Set([12, 40]))).toBe(false)
  // The pending result stays visible outside the cut.
  expect(crossesQuestionAnchor([reply], [], surface, new Set([40]))).toBe(true)
  // The pending result is gone from the surface and a retained checkpoint carries the same pending call.
  expect(crossesQuestionAnchor([reply], [pendingQuestion(12)], new Set([40]), new Set([40]))).toBe(true)
  // Nothing proves where the pending carrier lives: the cut stays refused.
  expect(crossesQuestionAnchor([reply], [], new Set([40]), new Set([40]))).toBe(true)
  // Another late record of the same call is not pending-carrier evidence.
  expect(crossesQuestionAnchor([reply], [lateReply(30, 12)], new Set([40]), new Set([40]))).toBe(true)
  // A reply inside the cut whose pending carrier moved into an exiting checkpoint is still together.
  expect(crossesQuestionAnchor([pendingQuestion(12), reply], [], new Set([12, 40]), new Set([12, 40]))).toBe(false)
  // Records without a late form never trigger the anchor check.
  expect(crossesQuestionAnchor([pendingQuestion(12)], [user(40, 'Continue.')], surface, new Set([40]))).toBe(false)
})
