import { isDeepStrictEqual } from 'node:util'
import type { ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { type ReadOrigin, type ReadTarget, readTargetSpan, resolveReadTarget } from '../../recovery/need'
import { readRecallEvent } from '../../recovery/recall'
import type { SourceSpan } from '../../session/sources'
import type { ReadAttempt } from './read-retention'

interface IndexedRead extends ReadOrigin {
  readonly actualPath: string
  readonly order: number
  readonly callId: string
  readonly declaration?: ToolSchema
}

type ReadStop = 'ambiguous' | 'no-source' | 'failed' | 'incomplete' | 'outside-read' | 'unverified'
export interface ReadLookupIssue {
  readonly target: ReadTarget
  readonly reason: ReadStop
}

function fileArgument(call: ToolCallBlock): string | undefined {
  try {
    const input = JSON.parse(call.arguments) as { file_path?: unknown } | null
    if (typeof input?.file_path === 'string' && input.file_path.trim() && !/[\r\n\0]/u.test(input.file_path)) return input.file_path
  } catch {
    // A call without a filename cannot establish a read of any particular file.
  }
}

function pathFrom(meta: unknown): string | undefined {
  if (meta && typeof meta === 'object' && 'path' in meta && typeof meta.path === 'string' && meta.path.trim() && !/[\r\n\0]/u.test(meta.path)) return meta.path
}

function lookupPath(path: string) {
  const slashed = path.replaceAll('\\', '/')
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

function mayBeFirst(target: ReadTarget, argument: string, known?: ReadOrigin): boolean {
  const wanted = lookupPath(target.path)
  const unknown = lookupPath(argument)
  const resolved = known ? lookupPath(known.path) : wanted
  const matches = (left: string, right: string) => resolveReadTarget({ ...target, path: left }, [{ path: right, argument: right, seq: 0 }]).kind === 'found'
  if (matches(wanted, unknown) || matches(unknown, resolved) || (known && unknown === lookupPath(known.argument))) return true
  // A parent-relative call without a resolved path may still name this file.
  return /(?:^|\/)\.\.(?:\/|$)/u.test(unknown) && unknown.split('/').at(-1) === resolved.split('/').at(-1)
}

function unavailableRange(target: ReadTarget, original: number, path: string, meta: unknown, text: string): ReadStop {
  if (!meta || typeof meta !== 'object' || !('offset' in meta) || !('lines' in meta) || !('totalLines' in meta)) return 'unverified'
  const { offset, lines, totalLines } = meta
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1 || !Array.isArray(lines) || typeof totalLines !== 'number') return 'unverified'
  if (
    offset > 1 ||
    ('truncatedByBytes' in meta && meta.truncatedByBytes === true) ||
    lines.length < totalLines ||
    lines.some((line) => typeof line?.text === 'string' && /\.\.\. \(line truncated to [0-9]+ chars\)$/u.test(line.text))
  )
    return 'incomplete'

  const empty = text === '<path>' + path + '</path>\n<type>file</type>\n<content>\n(End of file - total 0 lines)\n</content>'
  if (target.last > totalLines && ((totalLines === 0 && lines.length === 0 && empty) || readTargetSpan({ ...target, first: 1, last: 1 }, original, meta, text)))
    return 'outside-read'
  return 'unverified'
}

/** Index call order from the retention replay, keeping locations rather than file bodies. */
export function createAutomaticReadIndex(session: Session, liveFrom: number) {
  const origins: IndexedRead[] = []
  const unresolved = new Map<string, { order: number; reason: ReadStop }>()
  const indexed = new Set<string>()
  const canonicalPaths = new Map<string, string>()
  const caseAmbiguities = new Set<string>()
  let order = 0

  function attempted(reads: readonly ReadAttempt[]) {
    for (const { call, result, declaration } of reads) {
      const ordinal = order++
      const argument = fileArgument(call)
      if (!argument) continue
      const path = pathFrom(result?.data.meta)
      if (!path || !result) {
        if (!unresolved.has(argument)) {
          unresolved.set(argument, { order: ordinal, reason: result?.data.error || result?.data.message.isError ? 'failed' : 'unverified' })
        }
        continue
      }
      const resolved = lookupPath(path)
      const requested = lookupPath(argument)
      const canonical = path.replaceAll('\\', '/')
      const previous = canonicalPaths.get(resolved)
      if (previous === undefined) canonicalPaths.set(resolved, canonical)
      else if (previous !== canonical) caseAmbiguities.add(resolved)
      const key = JSON.stringify([resolved, requested])
      if (indexed.has(key)) continue
      indexed.add(key)
      origins.push({ argument: requested, path: resolved, actualPath: path, seq: result.seq, order: ordinal, callId: call.id, declaration })
    }
  }

  async function locate(
    targets: readonly ReadTarget[],
    declared: ToolSchema,
    isObserved: (seq: number) => boolean,
    valid: () => boolean
  ): Promise<{ readonly spans: readonly SourceSpan[]; readonly issues: readonly ReadLookupIssue[] } | undefined> {
    const spans: SourceSpan[] = []
    const issues: ReadLookupIssue[] = []
    const events = new Map<number, Awaited<ReturnType<typeof readRecallEvent>>>()

    async function check(target: ReadTarget): Promise<SourceSpan | ReadStop> {
      const match = resolveReadTarget({ ...target, path: lookupPath(target.path) }, origins)
      if (match.kind === 'ambiguous') return 'ambiguous'
      // The resolver returns the original object from this index.
      const origin = match.kind === 'found' ? (match.origin as IndexedRead) : undefined
      for (const [argument, prior] of unresolved) {
        if (origin && prior.order >= origin.order) break
        if (mayBeFirst(target, argument, origin)) return prior.reason
      }
      if (!origin) return 'no-source'
      if (caseAmbiguities.has(origin.path)) return 'ambiguous'
      if (!isDeepStrictEqual(origin.declaration, declared)) return 'unverified'
      if (!events.has(origin.seq)) events.set(origin.seq, await readRecallEvent(session, origin.seq))
      const event = events.get(origin.seq)
      if (event?.type !== 'tool/result' || event.surfaceOp !== 'append') return 'unverified'
      const { message, meta, error } = event.data
      if (error || message.isError) return 'failed'
      const [block] = message.content
      if (
        message.source.kind !== 'tool' ||
        message.source.callId !== origin.callId ||
        message.toolCallId !== origin.callId ||
        message.content.length !== 1 ||
        block?.type !== 'text' ||
        pathFrom(meta) !== origin.actualPath
      )
        return 'unverified'
      const span = readTargetSpan(target, event.seq, meta, block.text)
      const observed = origin.seq < liveFrom || isObserved(origin.seq)
      if (!span) {
        const reason = unavailableRange(target, event.seq, origin.actualPath, meta, block.text)
        return reason === 'outside-read' && !observed ? 'unverified' : reason
      }
      if (!observed) return 'unverified'
      return span
    }

    for (const target of targets) {
      if (!valid()) return undefined
      const result = await check(target)
      if (typeof result === 'string') issues.push({ target, reason: result })
      else spans.push(result)
    }
    if (valid()) return { spans, issues }
  }

  function possibleSequences(targets: readonly ReadTarget[]): readonly number[] {
    const result = new Set<number>()
    for (const target of targets) {
      const wanted = { ...target, path: lookupPath(target.path) }
      const paths = new Set(origins.filter((origin) => resolveReadTarget(wanted, [origin]).kind === 'found').map((origin) => origin.path))
      for (const origin of origins) {
        if (paths.delete(origin.path)) result.add(origin.seq)
        if (!paths.size) break
      }
    }
    return [...result]
  }

  return { attempted, locate, possibleSequences }
}
