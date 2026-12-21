import type { ToolCallBlock } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { readLineIntents, type ReadLineIntent } from '../context/retention'
import { activeMemoryReasons, addMemoryReason, endMemoryReason, recordMemoryUse, sameMemorySource, type MemoryEntry } from '../memory/obligations'
import { sessionKeyFromHeader } from '../session/session-log'
import type { SourceSpan } from '../session/sources'
import type { ReadRetentionFacts } from './read-retention'

type Directive = Exclude<ReadLineIntent, { kind: 'uncertain' }>
type ToolResult = SessionEvent<'tool/result'>

interface ReadOrigin {
  readonly argument: string
  readonly path: string
  readonly seq: number
}

interface PendingLine {
  readonly directive: Directive
  readonly basis: SourceSpan
  readonly origin?: ReadOrigin
  readonly guards?: readonly number[]
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
}

function pathMatches(path: string, read: ReadOrigin): boolean {
  const wanted = normalizePath(path)
  if (wanted === read.path || wanted === read.argument) return true
  if (/^(?:[A-Za-z]:|\/)|(?:^|\/)\.\.(?:\/|$)/u.test(wanted)) return false
  return read.path.endsWith('/' + wanted)
}

function fileArgument(declaration: ToolCallBlock): string | undefined {
  try {
    const args = JSON.parse(declaration.arguments) as { file_path?: unknown }
    if (typeof args?.file_path === 'string' && args.file_path.trim()) return normalizePath(args.file_path)
  } catch {
    // Invalid arguments do not establish a source.
  }
}

function metadataPath(result: ToolResult): string | undefined {
  const { meta } = result.data
  if (meta && typeof meta === 'object' && !Array.isArray(meta) && typeof meta.path === 'string' && meta.path && !/[\n\r\0]/u.test(meta.path)) {
    return meta.path
  }
}

/** Verify the logged built-in read envelope and derive exact offsets only on demand. */
function lineSpan(result: ToolResult, line: number): SourceSpan | undefined {
  const { meta, message, error } = result.data
  const path = metadataPath(result)
  const [block] = message.content
  if (
    !path ||
    !meta ||
    typeof meta !== 'object' ||
    Array.isArray(meta) ||
    message.isError !== false ||
    error ||
    message.content.length !== 1 ||
    block?.type !== 'text'
  )
    return undefined
  const { offset, lines, totalLines } = meta
  if (offset !== 1 || !Array.isArray(lines) || line > lines.length || totalLines !== lines.length) return undefined
  const rows = []
  for (const [index, record] of lines.entries()) {
    if (
      !record ||
      typeof record !== 'object' ||
      Array.isArray(record) ||
      record.number !== index + 1 ||
      typeof record.text !== 'string' ||
      /[\n\0]|\.\.\. \(line truncated to \d+ chars\)$/u.test(record.text)
    )
      return undefined
    rows.push(String(index + 1) + ': ' + record.text)
  }
  const header = '<path>' + path + '</path>\n<type>file</type>\n<content>\n'
  const envelope = header + rows.join('\n') + '\n\n(End of file - total ' + rows.length + ' lines)\n</content>'
  if (block.text !== envelope) return undefined
  // Keep the original numbered line plus one neighboring line on each side.
  const first = Math.max(0, line - 2)
  const last = Math.min(rows.length, line + 1)
  const start = Array.from(
    header +
      rows
        .slice(0, first)
        .map((row) => row + '\n')
        .join('')
  ).length
  const end = start + Array.from(rows.slice(first, last).join('\n') + '\n').length
  return { seq: result.seq, block: 0, start, end }
}

/** Continue the existing committed read-retention fold with exact line obligations. */
export function createReadLineMemory(session: Session) {
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  const reads = new Map<string, ReadOrigin>()
  const transient = new Set<number>()
  let recent: readonly number[] = []
  let pending: readonly PendingLine[] = []
  let entries: readonly MemoryEntry[] = []
  let unboundTurn: number | undefined

  function bind(request: PendingLine): PendingLine {
    if (request.origin || request.guards) return request
    const candidates = [...reads.values()].filter((read) => pathMatches(request.directive.path, read))
    if (!candidates.length) return request
    if (candidates.length !== 1) return { ...request, guards: candidates.map(({ seq }) => seq) }
    return { ...request, origin: candidates[0] }
  }

  const facts: ReadRetentionFacts = {
    watches: (message) => readLineIntents(message).length > 0,
    accepted(event, { turn }) {
      for (const directive of readLineIntents(event.data)) {
        if (directive.kind === 'uncertain') {
          // Without a locator, protect only the adjacent read group and the reads
          // in this turn. Later unrelated read groups may still be reduced.
          for (const seq of recent) transient.add(seq)
          unboundTurn = turn
          continue
        }
        const block = event.data.content[directive.block]
        if (block?.type !== 'text') continue
        const basis = { seq: event.seq, block: directive.block, start: 0, end: Array.from(block.text).length }
        if (directive.kind === 'release') {
          pending = pending.filter(
            (request) =>
              request.origin !== undefined ||
              request.directive.kind !== 'retain' ||
              request.directive.line !== directive.line ||
              normalizePath(request.directive.path) !== normalizePath(directive.path)
          )
        }
        const bound = bind({ directive, basis })
        if (bound.origin || bound.guards || directive.kind === 'retain') pending = [...pending, bound]
      }
    },
    closed(group, event) {
      if (!group.length) return
      recent = group.map(({ result }) => result.seq)
      for (const { call, result } of group) {
        if (result.seq < key.inheritedEventCount) continue
        const argument = fileArgument(call)
        if (!argument) continue
        const path = normalizePath(metadataPath(result) ?? argument)
        if (!reads.has(path)) reads.set(path, { path, argument, seq: result.seq })
      }
      if (unboundTurn === event.data.turn) for (const seq of recent) transient.add(seq)
      pending = pending.map(bind)
    },
    ended(turn) {
      if (unboundTurn === turn) {
        unboundTurn = undefined
        transient.clear()
      }
    },
  }

  async function resolve(signal?: AbortSignal): Promise<void> {
    const revision = session.seq
    const before = pending
    let updated = entries
    const unresolved: PendingLine[] = []
    const events = new Map<number, ToolResult | undefined>()
    for (const request of before) {
      if (signal?.aborted || session.seq !== revision) return
      const { origin, directive, basis } = request
      if (!origin) {
        if (directive.kind === 'retain') unresolved.push(request)
        continue
      }
      if (!events.has(origin.seq)) {
        const rows = await session.readEvents(SessionLogOffset(origin.seq), SessionLogOffset(origin.seq + 1)).catch(() => [])
        const [event] = rows
        events.set(
          origin.seq,
          rows.length === 1 && event?.seq === origin.seq && event.type === 'tool/result' && event.surfaceOp === 'append' ? event : undefined
        )
      }
      const event = events.get(origin.seq)
      const span = event && lineSpan(event, directive.line)
      if (!span) {
        if (directive.kind === 'retain') unresolved.push(event ? { directive, basis, guards: [origin.seq] } : request)
        continue
      }
      const source = { session: key, span }
      const purpose = 'line ' + directive.line
      if (directive.kind === 'retain') {
        updated = addMemoryReason(updated, source, {
          kind: 'retention',
          basis,
          since: Math.max(span.seq, basis.seq),
          duty: 'verbatim',
          scope: { object: origin.path, purpose },
        })
      } else if (directive.kind === 'release') {
        const entry = updated.find((item) => sameMemorySource(item.source, source))
        for (const reason of entry ? activeMemoryReasons(entry, basis.seq) : []) {
          if (reason.kind === 'retention' && reason.scope?.purpose === purpose) updated = endMemoryReason(updated, source, reason, { at: basis.seq, basis })
        }
      } else {
        updated = recordMemoryUse(updated, source, { session: key, basis, kind: 'reference' })
      }
    }
    if (!signal?.aborted && session.seq === revision && pending === before) {
      pending = unresolved
      entries = updated
    }
  }

  return {
    facts,
    resolve,
    read: () => entries,
    guards: () => [
      ...transient,
      ...pending.flatMap(({ directive, origin, guards }) => (directive.kind === 'retain' ? (guards ?? (origin ? [origin.seq] : [])) : [])),
    ],
    required: (at: number) => entries.flatMap((entry) => (activeMemoryReasons(entry, at).some(({ duty }) => duty === 'verbatim') ? [entry.source.span] : [])),
  }
}

export type ReadLineMemory = ReturnType<typeof createReadLineMemory>
