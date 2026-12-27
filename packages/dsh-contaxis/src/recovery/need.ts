import type { SourceSpan } from '../session/sources'

/** A numbered line or continuous range in the first read, inclusive and 1-based. */
export interface ReadTarget {
  readonly path: string
  readonly first: number
  readonly last: number
}

/** The call argument, resolved path, and original result sequence. Supply origins in call order. */
export interface ReadOrigin {
  readonly argument: string
  readonly path: string
  readonly seq: number
}

const quoted = String.raw`(?:\x60[^\x60\r\n]+\x60|"[^"\r\n]+"|(?<![a-zA-Z0-9])'[^'\r\n]+'|“[^”\r\n]+”|‘[^’\r\n]+’|「[^」\r\n]+」|『[^』\r\n]+』)`
const pathToken = String.raw`(?<path>[\p{L}\p{M}\p{N}_.@+~:/\\-]+?|${quoted})`
const quotedStart = /^[\x60"'“‘「『]/u
const chineseListJoin = /(?<=行|原文)(?:以及|还有|和|与|及|并)\s*(?=首次|第一次|最初|首轮|第|请)/u
const chineseRead = String.raw`(?:首次|第一次|最初(?:一次)?|首轮)\s*(?:读取|读到|读(?![取到]))`
const chineseLines = String.raw`(?<first>[0-9]+)(?:\s*行?\s*(?:至|到|[-–—~～])\s*第?\s*(?<last>[0-9]+))?\s*行`
const englishRead = String.raw`(?:(?:very\s+)?first|initial)\s+(?:reading|read)(?:\s+(?:result|output))?`
const englishLines = String.raw`lines?\s+(?<first>[0-9]+)(?:\s*(?:[-–—]|\b(?:to|through)\b)\s*(?<last>[0-9]+))?`

const addresses = [
  new RegExp(String.raw`^${chineseRead}\s*${pathToken}\s*(?:时\s*)?(?:的\s*)?(?:第\s*|(?<=\s))${chineseLines}$`, 'u'),
  new RegExp(String.raw`^(?:第\s*)?${chineseLines}\s*(?:来自|取自|出自)\s*${chineseRead}\s*${pathToken}$`, 'u'),
  new RegExp(String.raw`^${englishLines}\s+(?:of|from|in)\s+(?:the\s+)?${englishRead}\s+of\s+${pathToken}$`, 'iu'),
  new RegExp(String.raw`^(?:the\s+)?${englishRead}\s+of\s+${pathToken}(?:\s*[:,]\s*|\s+)${englishLines}$`, 'iu'),
  new RegExp(String.raw`^${englishLines}\s+(?:of|in)\s+${pathToken}\s+(?:from|in)\s+(?:the|its)\s+${englishRead}$`, 'iu'),
]

function validLines(first: number, last: number): boolean {
  return Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first
}

/** Parse one bare address, as used in a confirmed option or in a direct request. */
export function parseReadTarget(text: string): ReadTarget | undefined {
  for (const address of addresses) {
    const match = address.exec(text.trim())
    if (!match?.groups) continue
    const { path: token, first: start, last: end = start } = match.groups
    const wrapped = quotedStart.test(token)
    if (!wrapped && (chineseListJoin.test(token) || /^(?:了|时|的|第|时的)$/u.test(token))) return undefined
    const path = wrapped ? token.slice(1, -1) : token
    const first = Number(start)
    const last = Number(end)
    if (isFilePath(path) && validLines(first, last)) return { path, first, last }
  }
}

function isFilePath(path: string): boolean {
  return /[\p{L}\p{N}_]/u.test(path) && !/[\r\n\0<>]|(?:^|[/\\])\.\.?$|[/\\]$|^[A-Za-z]:$/u.test(path) && !/^[\p{L}][\p{L}\p{N}+.-]+:\/\//u.test(path)
}

const chineseRequestPrefix =
  /^(?:请\s*)?(?:帮我\s*)?(?:(?:逐字|原样)\s*)?(?:给出|给我|发给我|告诉我|贴出|贴一下|找回|恢复|回查|核对|查看|显示|重现|引用|对照|比较|抄出|列出)\s*/u
const chineseRequestSuffix =
  /(?:\s*(?:的\s*)?(?:原文|原始(?:文本|内容|输出))(?:\s*(?:分别)?\s*(?:是(?:什么|哪些)?|有什么|写了什么|[为是]何))?|\s*(?:分别)?\s*(?:是什么(?:内容)?|写了什么))$/u
const englishOriginalText = String.raw`(?:the\s+)?(?:(?:original|exact|verbatim)\s+(?:text|wording|contents?)\s+(?:of|from)\s+)?`
const englishRequestPrefix = new RegExp(
  String.raw`^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:show(?:\s+me)?|quote|recover|retrieve|reproduce|copy|paste|return|give\s+me|tell\s+me|verify|check|compare)\s+(?:verbatim\s+)?${englishOriginalText}`,
  'iu'
)
const englishRequestSuffix = /\s+(?:verbatim|exactly|as written)$/iu
const englishLineVerbatim = new RegExp(String.raw`^(${englishLines})\s+verbatim(?=\s+(?:from|of|in)\b)`, 'iu')
const englishQuestionPrefix = new RegExp(String.raw`^what(?:\s+(?:is|was|are|were)|['’]s)\s+${englishOriginalText}`, 'iu')
const englishQuestionSay = /^what\s+did\s+(.+)\s+say$/iu

function requestPart(text: string): { target: ReadTarget; action: boolean } | undefined {
  const part = text.trim()
  const bare = parseReadTarget(part)
  if (bare) return { target: bare, action: false }

  const chinese = part.replace(chineseRequestPrefix, '')
  const english = part.replace(englishRequestPrefix, '')
  const question = englishQuestionSay.exec(part)?.[1] ?? part.replace(englishQuestionPrefix, '')
  const candidates = [
    chinese,
    chinese.replace(chineseRequestSuffix, ''),
    english.replace(englishRequestSuffix, '').replace(englishLineVerbatim, '$1'),
    question,
  ]
  for (const address of candidates) {
    if (address === part) continue
    const target = parseReadTarget(address)
    if (target) return { target, action: true }
  }
}

const quotedOrSentenceEnd = new RegExp(String.raw`${quoted}|([。？！?!]+|\.(?=\s|$)|\r?\n)`, 'gu')
const quotedOrListJoin = new RegExp(String.raw`${quoted}|([、,，;；](?:\s+and\b)?|\s+and\s+|${chineseListJoin.source})`, 'giu')

function splitOutsideQuotes(text: string, boundary: RegExp): string[] {
  const parts: string[] = []
  let start = 0
  for (const match of text.matchAll(boundary)) {
    if (!match[1]) continue
    parts.push(text.slice(start, match.index))
    start = match.index + match[0].length
  }
  parts.push(text.slice(start))
  return parts
}

/** Parse a list of complete bare addresses without assigning action or authority. */
export function parseReadTargetList(text: string): readonly ReadTarget[] | undefined {
  const single = parseReadTarget(text)
  if (single) return [single]
  const targets: ReadTarget[] = []
  for (const part of splitOutsideQuotes(text, quotedOrListJoin)) {
    const target = parseReadTarget(part)
    if (!target) return undefined
    targets.push(target)
  }
  return targets
}

/** Accept full requests whose clauses are all direct, first-read requests. */
export function explicitReadTargets(text: string): readonly ReadTarget[] {
  if (/^(?: {4}|\t)[ \t]*\S/mu.test(text) || /\x60{3}|~~~/u.test(text)) return []
  const targets: ReadTarget[] = []
  for (const sentence of splitOutsideQuotes(text, quotedOrSentenceEnd)) {
    const clause = sentence.trim()
    if (!clause) continue
    const request = clause.replace(/^请问\s*[，,]?\s*/u, '')
    const single = requestPart(request)
    if (single?.action) {
      targets.push(single.target)
      continue
    }
    const parts = splitOutsideQuotes(request, quotedOrListJoin).map(requestPart)
    if (parts.some((part) => !part) || !parts.some((part) => part?.action)) return []
    for (const part of parts) if (part) targets.push(part.target)
  }
  return targets
}

function normalizePath(path: string): string {
  const slashed = path.replaceAll('\\', '/')
  const drive = /^[A-Za-z]:/u.exec(slashed)?.[0] ?? ''
  const body = slashed.slice(drive.length)
  const root = /^\/\/[^/]/u.test(body) && !drive ? '//' : body.startsWith('/') ? '/' : ''
  const segments = body.split('/').filter((segment) => segment && segment !== '.')
  return drive.toLowerCase() + root + segments.join('/')
}

/** Select the first call for the unique resolved file, including calls using another spelling. */
export function resolveReadTarget(
  target: ReadTarget,
  origins: readonly ReadOrigin[]
): { kind: 'found'; origin: ReadOrigin } | { kind: 'ambiguous' | 'no-source' } {
  const wanted = normalizePath(target.path)
  if (!isFilePath(target.path)) return { kind: 'no-source' }
  // A leading dot segment makes the relative reference exact even after normalization removes it.
  const explicitRelative = /^\.[/\\]/u.test(target.path)
  const allowSuffix = !explicitRelative && !/^(?:[A-Za-z]:|\/)|(?:^|\/)\.\.(?:\/|$)/u.test(wanted)
  const paths = new Set<string>()
  for (const origin of origins) {
    const path = normalizePath(origin.path)
    if (path && (path === wanted || normalizePath(origin.argument) === wanted || (allowSuffix && path.endsWith('/' + wanted)))) paths.add(path)
  }
  if (paths.size > 1) return { kind: 'ambiguous' }
  const origin = origins.find(({ path }) => paths.has(normalizePath(path)))
  return origin ? { kind: 'found', origin } : { kind: 'no-source' }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function codePointLength(text: string): number {
  let length = 0
  for (let offset = 0; offset < text.length; length++) offset += text.codePointAt(offset)! > 0xffff ? 2 : 1
  return length
}

/**
 * Verify the complete built-in read envelope and locate numbered lines in block 0.
 * The caller verifies the original success, path binding, and tool/block identity.
 */
export function readTargetSpan(target: ReadTarget, seq: number, meta: unknown, text: string): SourceSpan | undefined {
  if (!validLines(target.first, target.last) || !Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0) || !isRecord(meta)) return undefined
  const { path, offset, lines, totalLines, lang, truncatedByBytes } = meta
  if (
    typeof path !== 'string' ||
    !path.trim() ||
    /[\n\r\0<>]/u.test(path) ||
    offset !== 1 ||
    !Array.isArray(lines) ||
    target.last > lines.length ||
    totalLines !== lines.length ||
    (lang !== undefined && typeof lang !== 'string') ||
    (truncatedByBytes !== undefined && truncatedByBytes !== false)
  )
    return undefined
  const header = '<path>' + path + '</path>\n<type>file</type>\n<content>\n'
  let offsetInText = header.length
  let startOffset = 0
  let endOffset = 0
  if (!text.startsWith(header)) return undefined
  for (const [index, line] of (lines as readonly unknown[]).entries()) {
    const number = index + 1
    if (!isRecord(line) || line.number !== number || typeof line.text !== 'string' || /[\n\0]|\.\.\. \(line truncated to [0-9]+ chars\)$/u.test(line.text))
      return undefined
    const row = number + ': ' + line.text + '\n'
    if (!text.startsWith(row, offsetInText)) return undefined
    if (number === target.first) startOffset = offsetInText
    offsetInText += row.length
    if (number === target.last) endOffset = offsetInText - 1
  }
  if (text.slice(offsetInText) !== '\n(End of file - total ' + totalLines + ' lines)\n</content>') return undefined
  const start = codePointLength(text.slice(0, startOffset))
  const end = start + codePointLength(text.slice(startOffset, endOffset))
  return { seq, block: 0, start, end }
}
