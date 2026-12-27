import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { proposedVerificationAddress, proposedVerificationTargets, unresolvedVerificationAddress, verificationDependency } from '../../recovery/dependencies'
import { parseReadTargetList, type ReadTarget } from '../../recovery/need'
import type { DecisionSource, QuestionEvidence } from '../../session/decisions'
import type { GuardedInput } from './request-input-guard'
import { createVerificationJournal, verificationQuestion } from './verification-journal'

type History = NonNullable<Awaited<ReturnType<ReturnType<typeof createVerificationJournal>['history']>>>
type Verification = { readonly kind: 'linked'; readonly dependency: VerifiedDependency } | { readonly kind: 'unlinked' | 'uncertain' }

interface VerifiedDependency {
  readonly targets: readonly ReadTarget[]
  readonly valid: () => boolean
}
interface Proposal {
  readonly session: Session
  readonly targets: readonly ReadTarget[]
  readonly valid: () => boolean
}

const readLocator = /(?:首次|第一次|最初(?:一次)?|首轮)\s*读|第\s*\d+\s*行|\b(?:first|initial|earlier|original|previous)\s+read(?:ing)?\b|\blines?\s+\d/iu

function callKey(question: QuestionEvidence): string {
  return JSON.stringify([question.callSeq, question.callId, question.resultSeq])
}

function possibleTargets(sources: readonly DecisionSource[]): readonly ReadTarget[] | undefined {
  const targets: ReadTarget[] = []
  let complete = true
  const answered = new Set(sources.flatMap(({ question }) => (question?.form === 'late' ? [callKey(question)] : [])))

  function consider(text: string | undefined) {
    if (!text?.trim()) return
    const addresses = parseReadTargetList(text)
    if (addresses) targets.push(...addresses)
    else if (readLocator.test(text)) complete = false
  }

  for (const source of sources) {
    if (source.role === 'user' && !source.question && !source.userReplay) {
      consider(proposedVerificationAddress(source.text) ?? unresolvedVerificationAddress(source.text))
    }
    const question = source.question
    if (!question) continue
    if (question.form === 'pending' && answered.has(callKey(question))) continue
    for (const entry of question.questions) {
      if (!verificationQuestion(entry)) continue
      const answer = 'answer' in entry ? entry.answer : undefined
      if (answer?.state === 'skipped') continue
      consider(entry.question)
      consider(entry.header)
      consider(entry.detail)
      if (answer?.state === 'answered') {
        for (const label of answer.selected) consider(label)
        consider(answer.custom)
      }
      for (const option of entry.options ?? []) {
        if (answer && !answer.selected.includes(option.label)) continue
        if (!answer) consider(option.label)
        consider(option.description)
      }
    }
  }
  if (complete) return targets
}

/** The same verified dependency drives a continuation and future cut protection. */
export function createVerificationReads() {
  const journals = new WeakMap<Session, ReturnType<typeof createVerificationJournal>>()
  const proposed = new WeakMap<Agent, Proposal>()
  const outcomes = new WeakMap<History, ReturnType<typeof verificationDependency>>()

  function install(session: Session, journal: ReturnType<typeof createVerificationJournal>) {
    journals.set(session, journal)
  }

  function outcome(history: History) {
    if (!history.complete) return { kind: 'uncertain' } as const
    let result = outcomes.get(history)
    if (!result) {
      result = verificationDependency(history.sources)
      outcomes.set(history, result)
    }
    return result
  }

  function proposal(agent: Agent, input: GuardedInput | undefined) {
    proposed.delete(agent)
    if (input?.valid()) {
      const targets = proposedVerificationTargets(input.text)
      if (targets.length) proposed.set(agent, { session: agent.session, targets, valid: input.valid })
    }
  }

  async function linked(agent: Agent, signal: AbortSignal): Promise<Verification> {
    const session = agent.session
    const journal = journals.get(session)
    if (!journal?.hasPotential()) return { kind: 'unlinked' }
    const history = await journal.history(signal)
    if (!history || agent.session !== session) return { kind: 'uncertain' }
    const result = outcome(history)
    if (result.kind !== 'linked') return result
    const basisValid = await journal.verifyBasis(history, result.basis, signal)
    if (!basisValid) return { kind: 'uncertain' }
    return {
      kind: 'linked',
      dependency: { targets: result.targets, valid: () => agent.session === session && journals.get(session) === journal && basisValid() },
    }
  }

  async function protections(agent: Agent, signal: AbortSignal) {
    const session = agent.session
    const journal = journals.get(session)
    const staged = proposed.get(agent)
    const pending = staged?.session === session && staged.valid() ? staged.targets : []
    if (!journal?.hasPotential()) {
      return { targets: pending, complete: true, valid: () => !signal.aborted && agent.session === session && !journal?.hasPotential() }
    }
    const history = await journal.history(signal)
    if (!history?.complete || agent.session !== session) return undefined
    const result = outcome(history)
    const verified = result.kind === 'linked' && (await journal.verifyBasis(history, result.basis, signal))
    const targets = result.kind === 'linked' ? result.targets : result.kind === 'uncertain' ? possibleTargets(history.sources) : []
    if (!targets) return undefined
    // Decision effect can still be uncertain after all possible read ranges
    // are enumerated. An empty match in the read index then needs no lock.
    const complete = result.kind !== 'linked' || Boolean(verified)
    const valid = () => !signal.aborted && agent.session === session && journals.get(session) === journal && journal.current(history.revision)
    if (valid()) return { targets: [...targets, ...pending], complete, valid }
  }

  return {
    install,
    proposal,
    linked,
    protections,
    release: (session: Session) => journals.delete(session),
    invalidate(agent: Agent) {
      journals.get(agent.session)?.invalidate()
    },
  }
}
