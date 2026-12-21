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
