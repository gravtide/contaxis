import { projectToolEvidence, reportedJob } from '../compaction/handoff-tool'
import { projectDecisionEffects, type DecisionSource } from '../session/decisions'
import type { SessionKey, SourceSpan } from '../session/sources'
import { addMemoryReason, type MemoryEntry, type MemoryKind, type MemoryScope } from './obligations'

/** Consume verified original sources. Host answer attribution is supplied by the session layer. */
export function formMemory(session: SessionKey, input: DecisionSource, scope?: MemoryScope): readonly MemoryEntry[] {
  const whole = { seq: input.seq, block: input.block, start: 0, end: Array.from(input.text).length }
  if (!whole.end) return []
  let results: readonly MemoryEntry[] = []
  function add(kind: MemoryKind, basis = whole, associate = scope) {
    results = addMemoryReason(results, { session, span: basis }, { kind, basis, duty: 'recoverable', scope: associate, since: input.seq })
  }

  if (input.question) results = formDecisionMemory(session, [input], true)
  if (input.role === 'user' && /^(?:for (?:this|the current)\b[^\r\n,.]+ only\b|only for\b|仅限|只限|仅用于)/iu.test(input.text.trim())) {
    add('limitation')
  }
  if (input.role === 'tool' && input.toolName && input.isError === false) {
    const job = reportedJob(input)
    if (job?.state === 'open') add('unresolved', whole, { ...scope, object: scope?.object ?? job.key })
    if (input.toolName === 'read') {
      const points = Array.from(input.text)
      const evidence = projectToolEvidence(input, 'extended-evidence', true).spans
      const failures = evidence.filter(({ start, end }) =>
        /^[1-9]\d*: (?:.*\b(?:fail(?:ed|ure)?|error|fatal|panic|exception)\b|.*(?:失败|报错))/iu.test(points.slice(start, end).join(''))
      )
      for (const span of failures) add('counterevidence', span)
    }
  }
  return results
}

/** Form per-question reasons and retain explicit decisions under their own source spans. */
export function formDecisionMemory(session: SessionKey, sources: readonly DecisionSource[], historyComplete: boolean): readonly MemoryEntry[] {
  const { effects, questions } = projectDecisionEffects(sources, historyComplete)
  let entries: readonly MemoryEntry[] = []
  for (const question of questions) {
    const kind = question.status === 'answered' ? 'decision' : question.status === 'pending' || question.status === 'uncertain' ? 'unresolved' : undefined
    if (!kind || question.source.start === question.source.end) continue
    entries = addMemoryReason(
      entries,
      { session, span: question.source },
      {
        kind,
        basis: question.source,
        since: question.source.seq,
        duty: 'recoverable',
        subject: JSON.stringify([question.callSeq, question.question.id]),
      }
    )
  }
  for (const effect of effects) {
    const subject = spanKey(effect.scope)
    entries = addMemoryReason(
      entries,
      { session, span: effect.value },
      {
        kind: effect.status === 'uncertain' ? 'unresolved' : 'decision',
        basis: effect.basis,
        since: effect.basis.seq,
        duty: 'recoverable',
        subject,
        ...('endedBy' in effect && { ended: { at: effect.endedBy.seq, basis: effect.endedBy } }),
      }
    )
  }
  return entries
}

function spanKey(span: SourceSpan): string {
  return JSON.stringify([span.seq, span.block, span.start, span.end])
}
