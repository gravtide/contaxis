import { isDeepStrictEqual } from 'node:util'
import type { DecisionReplacement, DecisionRevisions, DecisionSource, QuestionAnswer, QuestionItem } from './decisions'
import type { SourceSpan } from './sources'

/** Applicability remains that of the original cited wording. */
export type DecisionEffect =
  | { readonly status: 'current' | 'uncertain'; readonly scope: SourceSpan; readonly value: SourceSpan; readonly basis: SourceSpan }
  | {
      readonly status: 'superseded' | 'revoked'
      readonly scope: SourceSpan
      readonly value: SourceSpan
      readonly basis: SourceSpan
      readonly endedBy: SourceSpan
    }

/** A host-confirmed answer has an identity independent from the decisions it may affect. */
export type QuestionConfirmation = {
  readonly callSeq: number
  readonly callId: string
  readonly source: SourceSpan
  readonly form: 'immediate' | 'pending' | 'late'
  readonly question: QuestionItem
  readonly answer?: QuestionAnswer
  readonly status: 'pending' | 'settled' | 'answered' | 'skipped' | 'uncertain'
  readonly applicability: 'unlinked' | 'uncertain'
}

interface Ended {
  readonly span: SourceSpan
  readonly basis: SourceSpan
  readonly status: 'superseded' | 'revoked'
}

interface Value {
  readonly text: string
  readonly span: SourceSpan
  readonly basis: SourceSpan
  readonly scope: SourceSpan
  readonly ended: Ended[]
}

interface Change {
  readonly reference: string
  readonly address?: string
  readonly part?: string
  readonly replacement?: { readonly text: string; readonly utf16Start: number }
}

type Proposal = { readonly value: Value; readonly target: SourceSpan; readonly basis: SourceSpan } & (
  { readonly kind: 'replace'; readonly current: SourceSpan; readonly text: string } | { readonly kind: 'revoke' }
)

// Complete, anchored statements are the only input that can authorize a change.
const changes = [
  /^Correction:\s*replace my earlier instruction(?:\s+#(?<address>\d+\/\d+))? "(?<reference>[^"\r\n]+)" with "(?<value>[^"\r\n]+)"\.?$/diu,
  /^更正[：:]\s*把我之前的要求(?:\s*#(?<address>\d+\/\d+)\s*)?“(?<reference>[^”\r\n]+)”改为“(?<value>[^”\r\n]+)”。?$/du,
  /^Correction:\s*in my earlier instruction(?:\s+#(?<address>\d+\/\d+))? "(?<reference>[^"\r\n]+)", replace "(?<part>[^"\r\n]+)" with "(?<value>[^"\r\n]+)"\.?$/diu,
  /^更正[：:]\s*在我之前的要求(?:\s*#(?<address>\d+\/\d+)\s*)?“(?<reference>[^”\r\n]+)”中，把“(?<part>[^”\r\n]+)”改为“(?<value>[^”\r\n]+)”。?$/du,
  /^(?:(?:Withdrawal|Correction):\s*)?(?:revoke|withdraw) my earlier instruction(?:\s+#(?<address>\d+\/\d+))? "(?<reference>[^"\r\n]+)"\.?$/diu,
  /^(?:撤销[：:]\s*)?撤销我之前的要求(?:\s*#(?<address>\d+\/\d+)\s*)?“(?<reference>[^”\r\n]+)”。?$/du,
  /^(?:Withdrawal|Correction):\s*in my earlier instruction(?:\s+#(?<address>\d+\/\d+))? "(?<reference>[^"\r\n]+)", (?:revoke|withdraw) "(?<part>[^"\r\n]+)"\.?$/diu,
  /^撤销[：:]\s*在我之前的要求(?:\s*#(?<address>\d+\/\d+)\s*)?“(?<reference>[^”\r\n]+)”中，撤销“(?<part>[^”\r\n]+)”。?$/du,
]

const possibleChange = /^(?:correction|withdrawal|revoke|withdraw|更正|修订|撤销)\s*[:：]|^(?:revoke|withdraw)\s/iu
const applicability =
  /(?:^|[;.!?]\s+)\s*(?:for|during|until|except|unless|if|when)\b[^,;.!?\r\n]*|(?:仅限|仅在|只在|只限|仅用于|仅供|除非|直到|若|如果)[^。！？；，\r\n]*|临时|正式|例外/giu

function readChange(text: string): Change | undefined {
  const trimmed = text.trim()
  for (const pattern of changes) {
    const match = pattern.exec(trimmed)
    const groups = match?.groups
    if (!groups?.reference) continue
    const { reference, address, part, value } = groups
    const offset = match?.indices?.groups?.value?.[0]
    return {
      reference,
      address,
      part,
      ...(value !== undefined && offset !== undefined && { replacement: { text: value, utf16Start: text.length - text.trimStart().length + offset } }),
    }
  }
}

/** Preview the wording proposed by a complete correction. The reference still needs verification. */
export function proposedDecisionText(text: string): string | undefined {
  const change = readChange(text)
  if (!change?.replacement) return undefined
  if (change.part === undefined) return change.replacement.text
  const start = change.reference.indexOf(change.part)
  if (!change.part.trim() || start < 0 || change.reference.indexOf(change.part, start + 1) >= 0) return undefined
  return change.reference.slice(0, start) + change.replacement.text + change.reference.slice(start + change.part.length)
}

function scopeCues(text: string): string[] {
  return [...text.matchAll(applicability)].map(([value]) => {
    // Common condition/occasion prefixes end at a separator. Preserve the qualifier itself.
    return value
      .split(/[,，：:]/u, 1)[0]
      .trim()
      .toLowerCase()
  })
}

function codePoints(text: string): number {
  return Array.from(text).length
}

function whole(source: DecisionSource): SourceSpan {
  return { seq: source.seq, block: source.block, start: 0, end: codePoints(source.text) }
}

function sourceKey({ seq, block }: Pick<SourceSpan, 'seq' | 'block'>): string {
  return `${seq}/${block}`
}

function validPosition(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function overlap(left: SourceSpan, right: SourceSpan): boolean {
  return left.start < right.end && right.start < left.end
}

function changeTarget(value: Value, part: string | undefined): SourceSpan | undefined {
  if (part === undefined) return value.span
  if (!part.trim()) return undefined
  const index = value.text.indexOf(part)
  if (index < 0 || value.text.indexOf(part, index + 1) >= 0) return undefined
  const start = value.span.start + codePoints(value.text.slice(0, index))
  return { ...value.span, start, end: start + codePoints(part) }
}

function questionKey({ question, header, detail, options, multiSelect }: QuestionItem): string {
  return JSON.stringify([question, header, detail, options?.map(({ label, description }) => [label, description]), multiSelect === true])
}

function questionEffects(questions: readonly QuestionConfirmation[], uncertain: Set<string>) {
  const byCall = new Map<string, QuestionConfirmation[]>()
  const byQuestion = new Map<string, QuestionConfirmation[]>()
  for (const row of questions) {
    const key = JSON.stringify([row.callSeq, row.callId, row.question.id])
    const sameCall = byCall.get(key) ?? []
    sameCall.push(row)
    byCall.set(key, sameCall)
    if (row.answer?.state === 'answered') {
      const subject = questionKey(row.question)
      const matching = byQuestion.get(subject) ?? []
      matching.push(row)
      byQuestion.set(subject, matching)
    }
  }
  const settled = new Set<QuestionConfirmation>()
  const conflicts = new Set<QuestionConfirmation>()
  for (const matching of byCall.values()) {
    const [pending, late] = matching
    if (
      matching.length === 2 &&
      pending.form === 'pending' &&
      late.form === 'late' &&
      pending.source.seq < late.source.seq &&
      questionKey(pending.question) === questionKey(late.question)
    )
      settled.add(pending)
    else if (matching.length > 1) for (const row of matching) conflicts.add(row)
  }
  for (const matching of byQuestion.values()) {
    const distinct = new Set(matching.map(({ answer }) => (answer?.state === 'answered' ? JSON.stringify([[...answer.selected].sort(), answer.custom]) : '')))
    if (distinct.size > 1) for (const row of matching) conflicts.add(row)
  }
  for (const row of [...settled, ...conflicts]) uncertain.add(sourceKey(row.source))
  return questions.map((row): QuestionConfirmation => {
    if (conflicts.has(row)) return { ...row, status: 'uncertain', applicability: 'uncertain' }
    if (settled.has(row)) return { ...row, status: 'settled' }
    return row
  })
}

function records(sources: readonly DecisionSource[]) {
  const byKey = new Map<string, DecisionSource>()
  const conflicting = new Set<string>()
  for (const source of sources) {
    const key = sourceKey(source)
    if (![source.seq, source.block, source.turn].every(validPosition)) {
      conflicting.add(key)
      continue
    }
    const previous = byKey.get(key)
    if (
      previous &&
      (source.text !== previous.text ||
        source.role !== previous.role ||
        source.turn !== previous.turn ||
        source.toolName !== previous.toolName ||
        source.isError !== previous.isError ||
        !isDeepStrictEqual(source.question, previous.question) ||
        !isDeepStrictEqual(source.userReplay, previous.userReplay))
    ) {
      conflicting.add(key)
    }
    byKey.set(key, source)
  }
  const ordered = [...byKey.values()].filter((source) => !conflicting.has(sourceKey(source)))
  ordered.sort((left, right) => left.seq - right.seq || left.block - right.block)
  return { ordered, conflicting }
}

function foldDecisions(sources: readonly DecisionSource[], requireUnique: boolean) {
  const { ordered, conflicting } = records(sources)
  const uncertain = new Set(conflicting)
  const revisions: DecisionReplacement[] = []
  const values: Value[] = []
  const lookup = new Map<string, Value[]>()
  const decisionScopes = new Set<SourceSpan>()
  const uncertainScopes = new Set<SourceSpan>()
  let unknownTarget = conflicting.size > 0
  const questions: QuestionConfirmation[] = []
  let currentSeq = -1
  let proposals: Proposal[] = []
  const addValue = (text: string, span: SourceSpan, basis: SourceSpan, scope = span) => {
    const value = { text, span, basis, scope, ended: [] }
    values.push(value)
    const matching = lookup.get(text)
    if (matching) matching.push(value)
    else lookup.set(text, [value])
  }
  const unresolved = (basis: SourceSpan, matching: readonly Value[]) => {
    uncertain.add(sourceKey(basis))
    if (!matching.length) unknownTarget = true
    for (const value of matching) {
      decisionScopes.add(value.scope)
      uncertainScopes.add(value.scope)
      uncertain.add(sourceKey(value.span))
    }
  }
  const applyProposals = () => {
    const conflicting = new Set<number>()
    for (const [index, proposal] of proposals.entries()) {
      for (let prior = 0; prior < index; prior++) {
        if (proposal.value !== proposals[prior].value || !overlap(proposal.target, proposals[prior].target)) continue
        conflicting.add(index)
        conflicting.add(prior)
      }
    }
    for (const [index, proposal] of proposals.entries()) {
      const { value, target, basis } = proposal
      decisionScopes.add(value.scope)
      if (conflicting.has(index)) {
        unresolved(basis, [value])
      } else if (proposal.kind === 'replace') {
        value.ended.push({ span: target, basis, status: 'superseded' })
        addValue(proposal.text, proposal.current, basis, value.scope)
        revisions.push({ previous: target, current: proposal.current })
      } else {
        value.ended.push({ span: target, basis, status: 'revoked' })
        // Consumers of replacements alone must keep both withdrawal and prior wording.
        uncertain.add(sourceKey(value.span))
        uncertain.add(sourceKey(basis))
      }
    }
    proposals = []
  }

  for (const source of ordered) {
    if (source.seq !== currentSeq) {
      applyProposals()
      currentSeq = source.seq
    }
    const basis = whole(source)
    const question = source.question
    if (question) {
      for (const item of question.questions) {
        const { id, question: prompt, header, detail, options, multiSelect } = item
        questions.push({
          callSeq: question.callSeq,
          callId: question.callId,
          source: basis,
          form: question.form,
          question: { id, question: prompt, header, detail, options, multiSelect },
          ...('answer' in item && { answer: item.answer }),
          status: 'answer' in item ? item.answer.state : 'pending',
          applicability: 'unlinked',
        })
      }
      continue
    }
    if (source.userReplay?.kind === 'conflict') {
      unresolved(basis, [])
      continue
    }
    if (source.role !== 'user' || source.userReplay || !source.text.trim()) continue
    const change = readChange(source.text)
    if (!change) {
      if (possibleChange.test(source.text.trimStart())) {
        const cited = [...source.text.matchAll(/"([^"\r\n]+)"|“([^”\r\n]+)”/gu)]
        unresolved(
          basis,
          cited.flatMap(([, english, chinese]) => lookup.get(english ?? chinese) ?? [])
        )
      } else addValue(source.text, basis, basis)
      continue
    }
    const cited = (lookup.get(change.reference) ?? []).filter(({ span }) => span.seq < source.seq)
    const addressed = change.address === undefined ? cited : cited.filter(({ span }) => sourceKey(span) === change.address)
    const candidates = addressed.flatMap((value) => {
      const target = changeTarget(value, change.part)
      return target && !value.ended.some(({ span }) => overlap(span, target)) ? [{ value, target }] : []
    })
    const next = change.replacement
    const oldCues = scopeCues(change.reference)
    const partCues = change.part === undefined ? [] : scopeCues(change.part)
    const newCues = next ? scopeCues(next.text) : oldCues
    if (
      candidates.length !== 1 ||
      (requireUnique && addressed.length !== 1) ||
      (next && (!next.text.trim() || (change.part === undefined ? oldCues.join('\n') !== newCues.join('\n') : partCues.length > 0 || newCues.length > 0))) ||
      partCues.length > 0
    ) {
      unresolved(basis, cited)
      continue
    }
    const [{ value, target }] = candidates
    if (next) {
      const start = codePoints(source.text.slice(0, next.utf16Start))
      const current = { seq: source.seq, block: source.block, start, end: start + codePoints(next.text) }
      proposals.push({ kind: 'replace', value, target, basis, current, text: next.text })
    } else proposals.push({ kind: 'revoke', value, target, basis })
  }
  applyProposals()
  // A conflicting correction must not authorize reusing a chain as settled.
  const decisions = values.filter(({ scope }) => decisionScopes.has(scope))
  for (const value of decisions) if (unknownTarget || uncertainScopes.has(value.scope)) uncertain.add(sourceKey(value.span))
  return { revisions, uncertain, decisions, unknownTarget, uncertainScopes, questions: questionEffects(questions, uncertain) }
}

export function decisionRevisions(sources: readonly DecisionSource[], requireUnique = true): DecisionRevisions {
  const { revisions, uncertain } = foldDecisions(sources, requireUnique)
  return { revisions, uncertain }
}

/** The caller supplies coverage for one lineage. Missing coverage cannot establish present effect. */
export function projectDecisionEffects(sources: readonly DecisionSource[], historyComplete: boolean) {
  const { revisions, uncertain, decisions, unknownTarget, uncertainScopes, questions } = foldDecisions(sources, true)
  const effects: DecisionEffect[] = []
  for (const { span, scope, basis, ended } of decisions) {
    if (!historyComplete || unknownTarget || uncertainScopes.has(scope)) {
      effects.push({ status: 'uncertain', scope, value: span, basis })
      continue
    }
    let cursor = span.start
    for (const part of [...ended].sort((left, right) => left.span.start - right.span.start)) {
      if (cursor < part.span.start) effects.push({ status: 'current', scope, basis, value: { ...span, start: cursor, end: part.span.start } })
      effects.push({ status: part.status, scope, basis, value: part.span, endedBy: part.basis })
      cursor = part.span.end
    }
    if (cursor < span.end) effects.push({ status: 'current', scope, basis, value: { ...span, start: cursor } })
  }
  return {
    revisions,
    uncertain,
    effects,
    questions: questions.map((question): QuestionConfirmation => (historyComplete ? question : { ...question, applicability: 'uncertain' })),
  }
}
