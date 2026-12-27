import { deriveEventMessage, SESSION_FORMAT_VERSION, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { extractTextBlocks } from '../../recovery/evidence'
import { proposedVerificationTargets } from '../../recovery/dependencies'
import { parseReadTargetList } from '../../recovery/need'
import { readRecallEvent } from '../../recovery/recall'
import { readUserOccurrence, type DecisionSource } from '../../session/decisions'
import type { RequestKey } from '../../session/requests'
import { readCheckpointEvidence } from '../engine/evidence'
import { json, lateQuestionKind, questionToolName, readQuestions } from '../questions/question-data'
import { questionServiceFor } from '../questions/question-service'

type User = SessionEvent<'user/message'>
type QuestionResult = SessionEvent<'tool/result'>
type QuestionCall = SessionEvent<'tool/call'>

type Candidate =
  | { readonly kind: 'user'; readonly seq: number; readonly turn?: number; readonly claimed: boolean; readonly relevant: boolean }
  | { readonly kind: 'late'; readonly seq: number; readonly turn?: number; readonly relevant: boolean }
  | { readonly kind: 'question'; readonly seq: number; readonly relevant: boolean }
  | { readonly kind: 'gap'; readonly seq: number }

interface Call {
  readonly event: QuestionCall
  readonly relevant: boolean
  result?: number
}

interface VerifiedHistory {
  readonly sources: readonly DecisionSource[]
  readonly complete: boolean
  readonly revision: number
}

const verificationCue = /验收|验證|验证|\b(?:acceptance|verif(?:ication|y|ying)|validat(?:ion|e|ing))\b/iu

export function verificationQuestion(question: { readonly question: string; readonly header?: string; readonly detail?: string }): boolean {
  return [question.question, question.header, question.detail].some((text) => text && verificationCue.test(text))
}

const changeCue = /更正|撤销|取消|改用|不再|重新|\b(?:correction|revoke|cancel|replace|withdraw|invalidate)\b/iu

function couldAffectVerification(call: QuestionCall): boolean {
  const questions = readQuestions(json(call.data.arguments))
  return !questions || questions.some((item) => verificationQuestion(item) || item.options?.some(({ label }) => parseReadTargetList(label) !== undefined))
}

function sameStep(step: RequestKey | undefined, event: RequestKey): boolean {
  return step?.turn === event.turn && step.step === event.step
}

/** Index candidate evidence as the committed log is replayed, and verify its originals on demand. */
export function createVerificationJournal(session: Session) {
  const candidates: Candidate[] = []
  const calls = new Map<string, Call>()
  const open = new Set<Call>()
  const checkpoints = new Set<number>()
  const cache = new Map<number, readonly DecisionSource[]>()
  let revision = 0
  let preset: string | undefined
  let changedPreset = false
  let hasPotential = false
  let possibleRequestTurn: number | undefined
  let checked: VerifiedHistory | undefined

  function add(candidate: Candidate) {
    candidates.push(candidate)
    revision++
  }

  function observe(event: SessionEvent, step: RequestKey | undefined, claimed: boolean) {
    switch (event.type) {
      case 'agent-preset/selected':
        if (preset !== event.data.agentPreset && hasPotential) {
          changedPreset = true
          revision++
        }
        preset = event.data.agentPreset
        break
      case 'user/message':
        if (event.surfaceOp !== 'append') {
          if (event.data.source.kind === 'compact-checkpoint') checkpoints.add(event.seq)
          break
        }
        if (event.data.source.kind === 'user') {
          if (claimed) {
            const text = event.data.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
            if (text.some((line) => proposedVerificationTargets(line).length > 0)) hasPotential = true
            if (text.some((line) => verificationCue.test(line))) possibleRequestTurn = step?.turn
          }
          const relevant = event.data.content.some((block) =>
            block.type === 'text' ? verificationCue.test(block.text) || (hasPotential && changeCue.test(block.text)) : hasPotential
          )
          if (claimed || relevant) add({ kind: 'user', seq: event.seq, turn: step?.turn, claimed, relevant })
        }
        if (event.data.source.kind === lateQuestionKind)
          add({ kind: 'late', seq: event.seq, turn: step?.turn, relevant: calls.get(event.data.source.callId)?.relevant ?? true })
        break
      case 'tool/call': {
        if (event.data.name !== questionToolName) {
          if (calls.has(event.data.callId)) revision++
          break
        }
        const relevant = event.data.turn === possibleRequestTurn && couldAffectVerification(event)
        if (relevant) hasPotential = true
        if (!sameStep(step, event.data) || calls.has(event.data.callId)) {
          if (relevant) add({ kind: 'gap', seq: event.seq })
          break
        }
        const call = { event, relevant }
        calls.set(event.data.callId, call)
        open.add(call)
        break
      }
      case 'tool/result': {
        if (event.surfaceOp !== 'append') break
        const call = calls.get(event.data.message.toolCallId)
        if (
          !call ||
          !sameStep(step, call.event.data) ||
          !sameStep(step, event.data) ||
          event.sourceEventSeqs?.length !== 1 ||
          event.sourceEventSeqs[0] !== call.event.seq
        )
          break
        if (call.result !== undefined) {
          if (call.relevant) add({ kind: 'gap', seq: event.seq })
          break
        }
        call.result = event.seq
        open.delete(call)
        if (event.data.message.isError !== true && !event.data.error) add({ kind: 'question', seq: event.seq, relevant: call.relevant })
        break
      }
      case 'step/end':
      case 'turn/end':
        for (const call of open) if (call.relevant) add({ kind: 'gap', seq: call.event.seq })
        open.clear()
        break
    }
  }

  async function ordinary(event: User, candidate: Extract<Candidate, { kind: 'user' }>, signal: AbortSignal) {
    if (event.data.source.kind !== 'user' || !candidate.claimed || candidate.turn === undefined) return undefined
    const occurrence = await readUserOccurrence(session, event, signal)
    if (!occurrence || event.data.content.some(({ type }) => type !== 'text')) return undefined
    return extractTextBlocks(event.data, {
      seq: event.seq,
      turn: candidate.turn,
      role: 'user',
      ...(occurrence.replay && { userReplay: occurrence.replay }),
    })
  }

  async function question(event: QuestionResult, signal: AbortSignal) {
    const evidence = await questionServiceFor(session)?.result(session, event, signal)
    if (!evidence) return undefined
    const sources = extractTextBlocks(event.data.message, {
      seq: event.seq,
      turn: event.data.turn,
      role: 'tool',
      toolName: questionToolName,
      isError: false,
    })
    if (sources.length === 1) return [{ ...sources[0], question: evidence }]
  }

  async function late(event: User, turn: number | undefined, signal: AbortSignal) {
    if (turn === undefined) return undefined
    const evidence = await questionServiceFor(session)?.late(session, event, signal)
    if (!evidence) return undefined
    return extractTextBlocks(event.data, { seq: event.seq, turn, role: 'user' }).map((source) => ({ ...source, question: evidence }))
  }

  function current(value: number) {
    return (
      value === revision &&
      session.inheritedEventCount === 0 &&
      session.header.version === SESSION_FORMAT_VERSION &&
      session.surface.contentGeneration === session.surface.replaceGeneration
    )
  }

  async function history(signal: AbortSignal): Promise<VerifiedHistory | undefined> {
    const at = revision
    if (!current(at) || signal.aborted) return undefined
    if (checked?.revision === at) return checked
    const sources: DecisionSource[] = []
    let complete = !changedPreset
    for (const candidate of candidates) {
      if (!current(at) || signal.aborted) return undefined
      if (candidate.kind === 'gap') {
        complete = false
        continue
      }
      // User identities are immutable at their original position. Question
      // evidence is rechecked because later log entries can conflict with a call.
      let records = candidate.kind === 'user' ? cache.get(candidate.seq) : undefined
      if (!records) {
        const event = await readRecallEvent(session, candidate.seq)
        if (event && deriveEventMessage(event) === session.deriveEventMessage(event)) {
          if (candidate.kind === 'user' && event.type === 'user/message') {
            records = await ordinary(event, candidate, signal)
            if (records && !signal.aborted) cache.set(event.seq, records)
          }
          if (candidate.kind === 'question' && event.type === 'tool/result') records = await question(event, signal)
          if (candidate.kind === 'late' && event.type === 'user/message') records = await late(event, candidate.turn, signal)
        }
      }
      if (records) sources.push(...records)
      else if (candidate.relevant) complete = false
    }
    if (!current(at) || signal.aborted) return undefined
    const facts = { sources, complete, revision: at }
    if (complete) checked = facts
    return facts
  }

  async function verifyBasis(history: VerifiedHistory, basis: readonly number[], signal: AbortSignal) {
    const visible = new Set<number>(session.surface.nodes)
    const sources = history.sources.filter(({ seq, question }) => basis.includes(seq) || (question && basis.includes(question.callSeq)))
    const witnessed = new Set(sources.flatMap(({ seq, question }) => (question ? [seq, question.callSeq] : [seq])))
    if (!basis.length || !basis.every((seq) => witnessed.has(seq))) return undefined
    const witnesses = new Map<number, number>(sources.map(({ seq }) => [seq, seq]))
    const shadowed = new Set(sources.flatMap(({ seq }) => (visible.has(seq) ? [] : [seq])))
    if (shadowed.size) {
      for (const seq of checkpoints) {
        if (!current(history.revision) || signal.aborted) return undefined
        if (!visible.has(seq)) continue
        const original = await readCheckpointEvidence(session, seq, signal)
        for (const source of original ?? []) {
          if (shadowed.delete(source.seq)) witnesses.set(source.seq, seq)
        }
        if (!shadowed.size) break
      }
    }
    if (shadowed.size) return undefined
    const positions = [...new Set(witnesses.values())]
    const valid = () => {
      if (signal.aborted || !current(history.revision)) return false
      const nodes = new Set<number>(session.surface.nodes)
      return positions.every((seq) => nodes.has(seq))
    }
    if (valid()) return valid
  }

  function invalidate() {
    revision++
    checked = undefined
  }

  return { observe, hasPotential: () => hasPotential, history, current, verifyBasis, invalidate }
}
