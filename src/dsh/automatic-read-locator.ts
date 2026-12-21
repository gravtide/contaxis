import { isDeepStrictEqual } from 'node:util'
import type { ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { type ReadOrigin, type ReadTarget, readTargetSpan, resolveReadTarget } from '../recovery/need'
import { readRecallEvent } from '../recovery/recall'
import type { SourceSpan } from '../session/sources'
import type { ReadAttempt } from './read-retention'

interface IndexedRead extends ReadOrigin {
  readonly order: number
  readonly callId: string
  readonly declaration?: ToolSchema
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

function basename(path: string): string {
  return path.replaceAll('\\', '/').split('/').at(-1)?.toLowerCase() ?? ''
}

/** Index call order from the retention replay, keeping locations rather than file bodies. */
export function createAutomaticReadIndex(session: Session, liveFrom: number) {
  const origins: IndexedRead[] = []
  const unresolved = new Map<string, number>()
  const indexed = new Set<string>()
  let order = 0

  function attempted(reads: readonly ReadAttempt[]) {
    for (const { call, result, declaration } of reads) {
      const ordinal = order++
      const argument = fileArgument(call)
      if (!argument) continue
      const path = pathFrom(result?.data.meta)
      if (!path || !result) {
        const name = basename(argument)
        if (name && !unresolved.has(name)) unresolved.set(name, ordinal)
        continue
      }
      const key = JSON.stringify([path, argument])
      if (indexed.has(key)) continue
      indexed.add(key)
      origins.push({ argument, path, seq: result.seq, order: ordinal, callId: call.id, declaration })
    }
  }

  async function locate(
    targets: readonly ReadTarget[],
    declared: ToolSchema,
    isObserved: (seq: number) => boolean,
    valid: () => boolean
  ): Promise<readonly SourceSpan[]> {
    const spans: SourceSpan[] = []
    const events = new Map<number, Awaited<ReturnType<typeof readRecallEvent>>>()
    for (const target of targets) {
      if (!valid()) return []
      const match = resolveReadTarget(target, origins)
      if (match.kind !== 'found') continue
      // The resolver returns the original object. An unresolved prior call
      // to the same filename can still be the first call to this source.
      const origin = match.origin as IndexedRead
      if ((unresolved.get(basename(origin.path)) ?? Infinity) < origin.order) continue
      if (!isDeepStrictEqual(origin.declaration, declared) || (origin.seq >= liveFrom && !isObserved(origin.seq))) continue
      if (!events.has(origin.seq)) events.set(origin.seq, await readRecallEvent(session, origin.seq))
      const event = events.get(origin.seq)
      if (event?.type !== 'tool/result' || event.surfaceOp !== 'append' || event.data.error) continue
      const { message, meta } = event.data
      const [block] = message.content
      if (
        message.isError !== false ||
        message.source.kind !== 'tool' ||
        message.source.callId !== origin.callId ||
        message.toolCallId !== origin.callId ||
        message.content.length !== 1 ||
        block?.type !== 'text' ||
        pathFrom(meta) !== origin.path
      )
        continue
      const span = readTargetSpan(target, event.seq, meta, block.text)
      if (span) spans.push(span)
    }
    return valid() ? spans : []
  }

  return { attempted, locate }
}
