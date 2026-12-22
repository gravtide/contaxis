import { formDecisionMemory, formMemory } from '../../memory/formation'
import { formatRecallSpan } from '../../recovery/recall'
import { decisionRevisions, type DecisionSource } from '../../session/decisions'
import type { SessionKey, SourceSpan } from '../../session/sources'
import { questionToolName } from '../questions/question-data'

/** A verified checkpoint establishes historical evidence only, not current decision coverage. */
export function inspectCheckpointMemory(key: SessionKey, checkpointSeq: number, sources: readonly DecisionSource[], limit: number): string[] {
  if (limit <= 0) return []
  const { revisions, uncertain } = decisionRevisions(sources)
  const decisions = formDecisionMemory(key, sources, false)
  const originals = new Map(sources.map((source) => [source.seq + '/' + source.block, source]))
  const rows: string[] = []
  const shown = new Set<string>()
  const add = (span: SourceSpan, reason: string) => {
    const address = formatRecallSpan(span)
    if (rows.length >= limit || shown.has(address)) return
    shown.add(address)
    rows.push('Memory ' + address + ' (checkpoint #' + checkpointSeq + '): ' + reason + '; current applicability unverified.')
  }
  const questions = decisions.flatMap((entry) => {
    const { span } = entry.source
    const question = originals.get(span.seq + '/' + span.block)?.question
    if (!question) return []
    const reason = entry.reasons.some(({ kind }) => kind === 'decision') ? 'recorded question answer' : 'question unresolved in this checkpoint'
    return [{ span, reason: reason + ' (call #' + question.callSeq + ')' }]
  })
  const first = questions[0]
  if (first) add(first.span, first.reason)
  for (const { previous, current } of [...revisions].reverse()) {
    add(current, 'explicit revision of ' + formatRecallSpan(previous))
    if (rows.length >= limit) return rows
  }
  for (let index = sources.length - 1; index >= 0; index--) {
    const source = sources[index]
    if (rows.length >= limit) return rows
    if (source.question || source.toolName === 'read') continue
    for (const {
      source: { span },
      reasons,
    } of formMemory(key, source)) {
      if (reasons.some(({ kind }) => kind === 'limitation')) add(span, 'recorded scope limitation')
      if (reasons.some(({ kind }) => kind === 'unresolved')) add(span, 'recorded unresolved work')
    }
  }
  for (const { span, reason } of questions.slice(1)) add(span, reason)
  for (const source of sources) {
    if (rows.length >= limit) break
    const end = Array.from(source.text).length
    if (!end) continue
    const span = { seq: source.seq, block: source.block, start: 0, end }
    if (uncertain.has(source.seq + '/' + source.block)) add(span, 'revision target requires review')
    if (source.toolName === questionToolName && !source.question) add(span, 'question tool provenance requires review')
  }
  return rows
}
