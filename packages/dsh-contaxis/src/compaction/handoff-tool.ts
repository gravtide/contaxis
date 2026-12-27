import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { QuestionItem } from '../session/decisions'
import type { SourceSpan } from '../session/sources'
import type { HandoffSource } from './handoff'

interface ToolEvidence {
  readonly text: string
  readonly start: number
  readonly end: number
}

export function countCodePoints(text: string): number {
  let length = 0
  for (let offset = 0; offset < text.length; length++) offset += text.codePointAt(offset)! > 0xffff ? 2 : 1
  return length
}

const questionTool = 'ask_user_question'
const nonempty = z.string().min(1)
const questionItem = z.strictObject({
  id: nonempty,
  question: nonempty,
  header: z.string().optional(),
  detail: z.string().optional(),
  options: z.array(z.strictObject({ label: nonempty, description: z.string().optional() })).optional(),
  multiSelect: z.boolean().optional(),
})
const answeredItem = questionItem.extend({
  answer: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('skipped') }),
    z.strictObject({ state: z.literal('answered'), selected: z.array(nonempty), custom: z.string().optional() }),
  ]),
})
const questionCall = {
  callSeq: z.number().int().nonnegative(),
  callId: nonempty,
  arguments: nonempty,
  resultSeq: z.number().int().nonnegative(),
}
const questionEvidence = z.discriminatedUnion('form', [
  z.strictObject({ ...questionCall, form: z.literal('pending'), questions: z.array(questionItem).min(1) }),
  z.strictObject({ ...questionCall, form: z.literal('immediate'), questions: z.array(answeredItem).min(1) }),
  z.strictObject({ ...questionCall, form: z.literal('late'), questions: z.array(answeredItem).min(1) }),
])
const argumentQuestions = z.object({
  questions: z.array(
    z.object({
      ...questionItem.omit({ multiSelect: true }).shape,
      multi_select: z.boolean().optional(),
    })
  ),
})
const answerItems = z.array(z.strictObject({ id: nonempty, selected: z.array(nonempty), custom: z.string().optional() }))
const immediatePayload = z.strictObject({ answers: answerItems })
const pendingPayload = z.strictObject({ pending: z.literal(true), callId: nonempty, message: nonempty })
const latePayload = z.strictObject({
  kind: z.literal('answer_to_pending_question'),
  tool: z.literal(questionTool),
  callId: nonempty,
  questions: z.array(questionItem),
  answers: answerItems,
})

function normalizeItems(items: readonly QuestionItem[]) {
  return items.map(({ id, question, header, detail, options, multiSelect }) => ({ id, question, header, detail, options, multiSelect }))
}

function validAnswer(item: z.infer<typeof answeredItem>, original: z.infer<typeof answerItems>[number]): boolean {
  const { answer, options, multiSelect } = item
  const { selected, custom } = original
  if (answer.state === 'skipped') return selected.length === 0 && custom === undefined
  return (
    JSON.stringify(selected) === JSON.stringify(answer.selected) &&
    custom === answer.custom &&
    (custom === undefined || custom.trim().length > 0) &&
    selected.length + Number(custom !== undefined) > 0 &&
    (multiSelect === true || selected.length + Number(custom !== undefined) === 1) &&
    new Set(selected).size === selected.length &&
    selected.every((label) => options?.filter((option) => option.label === label).length === 1)
  )
}

/** Validate the projection against source bytes. The host establishes official call and admission identity. */
export function verifiedQuestion(source: HandoffSource) {
  const evidence = questionEvidence.safeParse(source.question).data
  if (!evidence || Object.is(evidence.callSeq, -0) || Object.is(evidence.resultSeq, -0) || evidence.callSeq >= evidence.resultSeq) return undefined
  const { form, callId, resultSeq, questions } = evidence
  if (
    form === 'late'
      ? source.role !== 'user' || source.seq <= resultSeq
      : source.role !== 'tool' || source.toolName !== questionTool || source.isError !== false || source.seq !== resultSeq
  )
    return undefined
  const ids = new Set(questions.map((item) => item.id))
  if (ids.size !== questions.length) return undefined
  try {
    const args = argumentQuestions.safeParse(JSON.parse(evidence.arguments)).data
    if (!args) return undefined
    const identity = JSON.stringify(normalizeItems(questions))
    const asked = args.questions.map(({ multi_select, ...item }) => ({ ...item, multiSelect: multi_select }))
    if (identity !== JSON.stringify(normalizeItems(asked))) return undefined
    const body: unknown = JSON.parse(source.text)
    if (form === 'pending') return pendingPayload.safeParse(body).data?.callId === callId ? evidence : undefined
    const late = form === 'late' && latePayload.safeParse(body).data
    if (form === 'late' && (!late || late.callId !== callId || identity !== JSON.stringify(normalizeItems(late.questions)))) return undefined
    const answers = late ? late.answers : immediatePayload.safeParse(body).data?.answers
    if (answers?.length !== ids.size) return undefined
    const byId = new Map(answers.map((answer) => [answer.id, answer]))
    if (
      byId.size !== ids.size ||
      !questions.every((item) => {
        const original = byId.get(item.id)
        return original && validAnswer(item, original)
      })
    )
      return undefined
    return evidence
  } catch {
    return undefined
  }
}

export function isQuestionTool(source: HandoffSource): boolean {
  return source.role === 'tool' && source.toolName === questionTool
}

type VerifiedQuestion = NonNullable<ReturnType<typeof verifiedQuestion>>

export function questionReference(evidence: VerifiedQuestion) {
  const { callSeq, resultSeq, form } = evidence
  const digest = createHash('sha256').update(JSON.stringify(evidence), 'utf16le').digest('hex')
  return { callSeq, resultSeq, form, digest }
}

/** Bind pending and late records within the current ordered scope. */
export function questionTimeline(sources: readonly HandoffSource[]) {
  const evidenceBySource = new Map<HandoffSource, VerifiedQuestion>()
  const pending = new Map<number, HandoffSource>()
  const settled = new Map<number, HandoffSource>()
  const calls = new Map<string, number>()
  for (const source of sources) {
    if (!source.question) continue
    const evidence = verifiedQuestion(source)
    if (!evidence) return undefined
    const { callSeq, callId, form } = evidence
    if (calls.has(callId) && calls.get(callId) !== callSeq) return undefined
    calls.set(callId, callSeq)
    evidenceBySource.set(source, evidence)
    if (settled.has(callSeq)) return undefined
    const original = pending.get(callSeq)
    if (form === 'pending') {
      if (original) return undefined
      pending.set(callSeq, source)
    } else {
      if (original) {
        const previous = evidenceBySource.get(original)!
        if (form !== 'late' || previous.arguments !== evidence.arguments || previous.resultSeq !== evidence.resultSeq || previous.callId !== callId)
          return undefined
      }
      settled.set(callSeq, source)
    }
  }
  return { evidenceBySource, pending, settled }
}

export function renderQuestion(
  source: HandoffSource,
  evidence: VerifiedQuestion,
  quote: (text: string) => string,
  settled?: HandoffSource,
  ambiguous: ReadonlySet<string> = new Set()
): string {
  const { callSeq, resultSeq } = evidence
  const key = `#${source.seq}/${source.block}`
  if (settled) return `Question result ${key} (call #${callSeq}): pending at this result; late reply recorded at #${settled.seq}/${settled.block}.`
  const origin =
    evidence.form === 'late'
      ? `late user reply ${key}, original result #${resultSeq}`
      : evidence.form === 'pending'
        ? `pending at tool result ${key}`
        : `user answer at tool result ${key}`
  return evidence.questions
    .map((item) => {
      const qualifiers = [item.header, item.detail].filter((value) => value !== undefined).map(quote)
      const prompt = [quote(item.question), ...qualifiers].join(' ')
      const leading = `Question #${callSeq} ${quote(item.id)} (${origin}): model asked ${prompt}`
      if (!('answer' in item)) {
        const options = item.options?.map(({ label, description }) => (description === undefined ? quote(label) : `${quote(label)} (${quote(description)})`))
        const offered = options?.length ? `; model offered [${options.join(', ')}]${item.multiSelect ? ' (multiple choices allowed)' : ''}` : ''
        return `${leading}${offered}; awaiting a reply when the foreground wait ended. Later replies count at admission.`
      }
      if (item.answer.state === 'skipped') return `${leading}; user skipped this question.`
      const selected = item.answer.selected.map((label) => {
        const description = item.options?.find((option) => option.label === label)?.description
        return description === undefined ? quote(label) : `${quote(label)} (offered as ${quote(description)})`
      })
      const choice = selected.length ? `; user selected [${selected.join(', ')}]` : ''
      const custom = item.answer.custom === undefined ? '' : `; user supplied ${quote(item.answer.custom)}`
      return `${leading}${choice}${custom}.${ambiguous.has(item.id) ? ' Current applicability needs verification.' : ''}`
    })
    .join('\n')
}

const pathValue = /^(?:[a-z]:)?[\p{L}\p{N}_.@+~() /\\-]{1,224}$/iu
const reportPath = /^(?=[^\s]*[./\\])(?:[a-z]:)?[\p{L}\p{N}_.@+~/\\-]{1,224}$/iu
const identifier = /^[a-z0-9][a-z0-9_.@+-]{0,79}$/iu
const status = /^(?:pass|fail|ok|pending|running|skipped|cancelled|canceled|interrupted|complete|incomplete|unknown|error|timeout|signed|unsigned)$/iu
const count = /^[0-9]{1,12}(?:\/[0-9]{1,12})?$/u
const reportFields = new Map([
  ['status', status],
  ['result', status],
  ['state', status],
  ['test', identifier],
  ['suite', identifier],
  ['target', identifier],
  ['platform', identifier],
  ['component', identifier],
  ['version', identifier],
  ['build', identifier],
  ['commit', identifier],
  ['artifact', reportPath],
  ['output', reportPath],
  ['path', reportPath],
  ['report', reportPath],
  ['total', count],
  ['passed', count],
  ['failed', count],
  ['progress', count],
  ['line', count],
])

const extendedIdentifiers = new Set(['evidence', 'evidence_id', 'proof', 'proof_id', 'job'])

function structuredReport(line: string, extended: boolean): Map<string, string> | undefined {
  if (!line || line.length > 320) return undefined
  const fields = line.split(extended ? /; *| +(?=[a-z_]+=)/u : /; *| +(?=[a-z]+=)/u)
  const seen = new Map<string, string>()
  for (const field of fields) {
    const split = field.indexOf('=')
    if (split <= 0) return undefined
    const key = field.slice(0, split)
    const value = field.slice(split + 1)
    const pattern = extended && extendedIdentifiers.has(key) ? identifier : reportFields.get(key)
    if (seen.has(key) || !pattern?.test(value)) return undefined
    seen.set(key, value)
  }
  if (seen.has('status') || seen.has('result') || seen.has('state')) return seen
}

/** Correlate only a complete, single-record report with a stable job identifier. */
export function reportedJob(source: HandoffSource): { key: string; state: 'open' | 'terminal' } | undefined {
  const { role, toolName, isError, text } = source
  // Stdout and file contents may print status-like records. Keep them as evidence
  // without letting them close another report.
  if (role !== 'tool' || isError !== false || !toolName || toolName === 'read' || shellTools.has(toolName) || !/^[a-zA-Z_][\w.-]{0,63}$/u.test(toolName)) {
    return undefined
  }
  const fields = structuredReport(text, true)
  if (!fields?.has('job') || fields.has('state') || fields.has('result')) return undefined
  const phase = fields.get('status')?.toLowerCase() ?? ''
  const state = /^(?:running|pending)$/u.test(phase)
    ? 'open'
    : /^(?:pass|fail|complete|error|cancelled|canceled|timeout)$/u.test(phase)
      ? 'terminal'
      : undefined
  fields.delete('status')
  if (state) return { key: JSON.stringify([toolName, ...[...fields].sort()]), state }
}

const failureCue = /(?:\b(?:fail(?:ed|ure)?|error|timed?[- ]out|interrupted|pending|unsigned)\b|失败|中断|待验|未验|未签|超时)/iu
const eol = /\r?\n/u

function readEvidence(text: string, extended: boolean, reviewRanges: boolean): ToolEvidence[] | undefined {
  const lines = text.split(eol)
  const pathLine = lines[0]
  const path = /^<path>([^<>\r\n]+)<\/path>$/u.exec(pathLine)?.[1]
  if (!path || !pathValue.test(path) || lines[1] !== '<type>file</type>' || lines[2] !== '<content>' || lines.at(-1) !== '</content>') return undefined
  const footer = lines.at(-2) ?? ''
  if (!/^\((?:End of file - total \d+ lines|(?:Output capped\. Showing|Showing) lines \d+-\d+(?: of \d+)?\. Use offset=\d+ to continue\.)\)$/u.test(footer)) {
    return undefined
  }
  const rows = lines.slice(3, -2)
  if (rows.length && rows.pop() !== '') return undefined
  // The built-in read writes a line-numbered window using LF, even for a CRLF source file.
  if (text.includes('\r')) return undefined

  const records: ToolEvidence[] = [{ text: `file ${JSON.stringify(path)}`, start: 0, end: countCodePoints(pathLine) }]
  let offset = records[0].end + '\n<type>file</type>\n<content>\n'.length
  let previousLine: number | undefined
  for (const row of rows) {
    const match = /^([1-9][0-9]*): (.*)$/u.exec(row)
    if (!match) return undefined
    const [, label, body] = match
    const number = Number(label)
    if (!Number.isSafeInteger(number) || (previousLine !== undefined && number !== previousLine + 1)) return undefined
    const end = offset + countCodePoints(row)
    if (structuredReport(body, extended)) records.push({ text: `line ${label} reports ${body}`, start: offset, end })
    else if (failureCue.test(body)) {
      const range = reviewRanges ? ' [' + offset + ',' + end + ')' : ''
      records.push({ text: 'line ' + label + ' needs review' + range, start: offset, end })
    }
    previousLine = number
    offset = end + 1
  }
  return records
}

const shellTools = new Set(['bash', 'pwsh'])
const shellStatus = /^(?:\[exit code: (-?[0-9]{1,10})\]|\[killed by signal: (SIG[A-Z0-9]{1,12})\]|\[timed out after ([0-9]{1,12})ms\])$/u
const spillMarker = /^\[output truncated; full output: (.+)\]$/u

function lineEvidence(text: string, project: (line: string) => string | undefined): ToolEvidence[] {
  const output: ToolEvidence[] = []
  let start = 0
  for (const [, line, separator] of text.matchAll(/([^\r\n]*)(\r\n|[\r\n]|$)/gu)) {
    const end = start + countCodePoints(line)
    const detail = project(line)
    if (detail) output.push({ text: detail, start, end })
    start = end + separator.length
  }
  return output
}

function shellEvidence(line: string, extended: boolean): string | undefined {
  // Shell stdout can mimic the terminal renderer's markers, so report them as output.
  const spill = spillMarker.exec(line)?.[1]
  if (spill && pathValue.test(spill)) return `reported full output ${JSON.stringify(spill)}`
  if (shellStatus.test(line)) return `output reports ${line}`
  if (structuredReport(line, extended)) return `output reports ${line}`
}

export function projectToolEvidence(
  source: HandoffSource,
  mode: 'status-only' | 'evidence' | 'extended-evidence',
  reviewRanges: boolean
): { readonly detail: string; readonly spans: SourceSpan[] } {
  const { seq, block, text, isError, toolName } = source
  const operation = toolName && /^[a-zA-Z_][\w.-]{0,63}$/u.test(toolName) ? ` (${toolName})` : ''
  const outcome = isError ? 'execution failed' : 'result recorded'
  let records: ToolEvidence[] = []
  if (mode !== 'status-only' && isError === false && toolName && operation) {
    const extended = mode === 'extended-evidence'
    if (toolName === 'read') records = readEvidence(text, extended, reviewRanges) ?? []
    else if (shellTools.has(toolName)) records = lineEvidence(text, (line) => shellEvidence(line, extended))
    else records = lineEvidence(text, (line) => (structuredReport(line, extended) ? `output reports ${line}` : undefined))
  }
  // An opaque body may be important. Record the need to inspect it without copying instructions
  // or assigning a business outcome based on arbitrary stdout, file content, or error prose.
  const detail = records.length
    ? `${outcome}; ${records.map((record) => record.text).join('; ')}`
    : `${outcome}${mode !== 'status-only' && text.trim() ? '; body available at source' : ''}`
  const spans = records.map(({ start, end }) => ({ seq, block, start, end }))
  return { detail: `${operation}: ${detail}.`, spans: spans.length ? spans : [{ seq, block, start: 0, end: 0 }] }
}
