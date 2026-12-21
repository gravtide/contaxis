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

function isStructuredReport(line: string): boolean {
  if (!line || line.length > 320) return false
  const fields = line.split(/; *| +(?=[a-z]+=)/u)
  const seen = new Set<string>()
  for (const field of fields) {
    const split = field.indexOf('=')
    if (split <= 0) return false
    const key = field.slice(0, split)
    const value = field.slice(split + 1)
    if (seen.has(key) || !reportFields.get(key)?.test(value)) return false
    seen.add(key)
  }
  return seen.has('status') || seen.has('result') || seen.has('state')
}

const failureCue = /(?:\b(?:fail(?:ed|ure)?|error|timed?[- ]out|interrupted|pending|unsigned)\b|失败|中断|待验|未验|未签|超时)/iu
const eol = /\r?\n/u

function readEvidence(text: string): ToolEvidence[] | undefined {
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
    if (isStructuredReport(body)) records.push({ text: `line ${label} reports ${body}`, start: offset, end })
    else if (failureCue.test(body)) records.push({ text: `line ${label} needs review`, start: offset, end })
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

function shellEvidence(line: string): string | undefined {
  // Shell stdout can mimic the terminal renderer's markers, so report them as output.
  const spill = spillMarker.exec(line)?.[1]
  if (spill && pathValue.test(spill)) return `reported full output ${JSON.stringify(spill)}`
  if (shellStatus.test(line)) return `output reports ${line}`
  if (isStructuredReport(line)) return `output reports ${line}`
}

export function projectToolEvidence(source: HandoffSource, mode: 'status-only' | 'evidence'): { readonly detail: string; readonly spans: SourceSpan[] } {
  const { seq, block, text, isError, toolName } = source
  const operation = toolName && /^[a-zA-Z_][\w.-]{0,63}$/u.test(toolName) ? ` (${toolName})` : ''
  const outcome = isError ? 'execution failed' : 'result recorded'
  let records: ToolEvidence[] = []
  if (mode === 'evidence' && isError === false && toolName && operation) {
    if (toolName === 'read') records = readEvidence(text) ?? []
    else if (toolName && shellTools.has(toolName)) records = lineEvidence(text, shellEvidence)
    else records = lineEvidence(text, (line) => (isStructuredReport(line) ? `output reports ${line}` : undefined))
  }
  // An opaque body may be important. Record the need to inspect it without copying instructions
  // or assigning a business outcome based on arbitrary stdout, file content, or error prose.
  const detail = records.length
    ? `${outcome}; ${records.map((record) => record.text).join('; ')}`
    : `${outcome}${mode === 'evidence' && text.trim() ? '; body available at source' : ''}`
  const spans = records.map(({ start, end }) => ({ seq, block, start, end }))
  return { detail: `${operation}: ${detail}.`, spans: spans.length ? spans : [{ seq, block, start: 0, end: 0 }] }
}
