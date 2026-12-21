import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { proposedVerificationTargets, verificationDependency } from '../recovery/dependencies'
import { parseReadTarget, type ReadTarget } from '../recovery/need'
import type { DecisionSource } from '../session/decisions'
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

function possibleTargets(sources: readonly DecisionSource[]): readonly ReadTarget[] {
  const possible: ReadTarget[] = []
  for (const source of sources) {
    if (source.role === 'user' && !source.question && !source.userReplay) possible.push(...proposedVerificationTargets(source.text))
    const question = source.question
    if (!question) continue
    if (question.form === 'pending') {
      for (const entry of question.questions) {
        if (verificationQuestion(entry)) {
          for (const { label } of entry.options ?? []) {
            const target = parseReadTarget(label)
            if (target) possible.push(target)
          }
        }
      }
    } else {
      for (const entry of question.questions) {
        if (!verificationQuestion(entry) || entry.answer.state !== 'answered') continue
        for (const label of [...entry.answer.selected, ...(entry.answer.custom ? [entry.answer.custom] : [])]) {
          const target = parseReadTarget(label)
          if (target) possible.push(target)
        }
      }
    }
  }
  return possible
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
    if (!history || agent.session !== session) return undefined
    const result = outcome(history)
    const verified = result.kind === 'linked' && (await journal.verifyBasis(history, result.basis, signal))
    const complete = Boolean(verified) || result.kind === 'unlinked'
    const targets = result.kind === 'linked' ? result.targets : result.kind === 'uncertain' ? possibleTargets(history.sources) : []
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
