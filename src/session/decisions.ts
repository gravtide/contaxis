import type { SourceSpan } from './sources'
export { decisionRevisions, projectDecisionEffects } from './decision-effects'
export type { DecisionEffect, QuestionConfirmation } from './decision-effects'

/** An original text block and, when available, its verified host question attribution. */
export interface DecisionSource {
  readonly seq: number
  readonly block: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly turn: number
  readonly toolName?: string
  readonly isError?: boolean
  readonly question?: QuestionEvidence
}

export interface QuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

export type QuestionAnswer = { readonly state: 'answered'; readonly selected: readonly string[]; readonly custom?: string } | { readonly state: 'skipped' }

interface QuestionCallEvidence {
  readonly callSeq: number
  readonly callId: string
  readonly arguments: string
  readonly resultSeq: number
}

type AnsweredQuestion = QuestionItem & { readonly answer: QuestionAnswer }

/** Questions are addressed by call sequence and question ID, within the owning session. */
export type QuestionEvidence = QuestionCallEvidence &
  (
    | { readonly form: 'immediate'; readonly questions: readonly AnsweredQuestion[] }
    | { readonly form: 'pending'; readonly questions: readonly QuestionItem[] }
    | { readonly form: 'late'; readonly questions: readonly AnsweredQuestion[] }
  )

export interface DecisionReplacement {
  readonly previous: SourceSpan
  readonly current: SourceSpan
}

export interface DecisionRevisions {
  readonly revisions: readonly DecisionReplacement[]
  /** Source keys have the form `seq/block`. */
  readonly uncertain: ReadonlySet<string>
}
