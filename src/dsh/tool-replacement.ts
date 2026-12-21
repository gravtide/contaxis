import type {} from '@deepseek-ai/dsh-compaction-basic'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { sessionKeyFromHeader } from '../session/session-log'
import { sameSessionKey, type SourceSpan } from '../session/sources'

type ToolResult = SessionEvent<'tool/result'>
const position = z.int().nonnegative()
const sourceSpan = z.object({ seq: position, block: position, start: position, end: position }).refine(({ start, end }) => start < end)
const metadata = z.object({
  version: z.literal(1),
  session: z.object({
    id: z.string(),
    createdAt: position,
    version: position,
    cwd: z.string().optional(),
    isSeeded: z.boolean(),
    inheritedEventCount: position,
  }),
  outputSeq: position,
  originalSeq: position,
  representativeSeq: position.optional(),
  retained: z.array(sourceSpan),
})

export interface ToolReplacementSource {
  readonly originalSeq: number
  readonly representativeSeq?: number
  readonly retained: readonly SourceSpan[]
}

interface ToolReplacement extends ToolReplacementSource {
  readonly current: ToolResult
  readonly content: readonly ContentBlock[]
  readonly expectedGeneration: number
}

export function matchesToolReplacementPrice(event: ToolResult, price: SessionEvent | undefined): price is SessionEvent<'compaction/prune'> {
  if (event.surfaceOp === 'append' || price?.type !== 'compaction/prune' || price.seq !== event.seq - 1) return false
  const { startSeq, endSeq } = event.surfaceOp
  const { shadowedRange, shadowedSeqs } = price.data
  return startSeq === endSeq && shadowedRange.start === startSeq && shadowedRange.end === endSeq && shadowedSeqs.length === 1 && shadowedSeqs[0] === startSeq
}

export async function readToolReplacement(session: Session, event: ToolResult): Promise<ToolReplacementSource | undefined> {
  if (event.surfaceOp === 'append' || event.seq < 1) return undefined
  let price: SessionEvent | undefined
  try {
    const events = await session.readEvents(SessionLogOffset(event.seq - 1), SessionLogOffset(event.seq + 1))
    if (events.length === 2 && isDeepStrictEqual(events[1], event)) price = events[0]
  } catch {
    return undefined
  }
  if (!matchesToolReplacementPrice(event, price)) return undefined
  if (!('contaxisReplacement' in price.data)) return undefined
  const parsed = metadata.safeParse(price.data.contaxisReplacement)
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  if (!parsed.success || parsed.data.outputSeq !== event.seq || !sameSessionKey(parsed.data.session, key)) return undefined
  const { originalSeq, representativeSeq, retained } = parsed.data
  if (
    !event.sourceEventSeqs?.some((seq) => seq === originalSeq) ||
    originalSeq < session.inheritedEventCount ||
    originalSeq > event.surfaceOp.startSeq ||
    retained.some(({ seq }) => seq !== originalSeq) ||
    (representativeSeq !== undefined && (representativeSeq >= event.seq || representativeSeq === originalSeq))
  )
    return undefined
  return { originalSeq, ...(representativeSeq === undefined ? {} : { representativeSeq }), retained }
}

/** Replace one still-current result and price the shadowed node in the same in-memory append. */
export function replaceToolResult(
  session: Session,
  meter: Pick<TokenMeter, 'estimateMessage'>,
  { current, content, expectedGeneration, originalSeq, representativeSeq, retained }: ToolReplacement
): ToolResult | undefined {
  const { seq } = current
  const ownsNode = () => session.surface.contentGeneration === expectedGeneration && session.surface.nodes.includes(seq)
  if (!ownsNode()) return undefined
  const message = session.deriveEventMessage(current)
  if (message?.role !== 'tool' || !session.deriveMessages().includes(message)) return undefined
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  const source = metadata.safeParse({
    version: 1,
    session: key,
    outputSeq: session.seq + 1,
    originalSeq,
    ...(representativeSeq === undefined ? {} : { representativeSeq }),
    retained,
  })
  if (
    !source.success ||
    originalSeq < session.inheritedEventCount ||
    originalSeq > seq ||
    retained.some((span) => span.seq !== originalSeq) ||
    (representativeSeq !== undefined && (representativeSeq >= session.seq || representativeSeq === originalSeq))
  )
    return undefined

  const shadowedTokenCount = meter.estimateMessage(message)
  if (!ownsNode() || source.data.outputSeq !== session.seq + 1 || !Number.isSafeInteger(shadowedTokenCount) || shadowedTokenCount < 0) return undefined
  const {
    session: { cwd, ...owner },
    representativeSeq: representative,
    ...record
  } = source.data
  const sourceEventSeqs = originalSeq === seq ? [seq] : [SessionSeq(originalSeq), seq]
  // DSH requires byte-equivalent result metadata on a replacement. Provenance
  // travels with the native shadow price instead, in the same accepted batch.
  const price = {
    shadowedRange: { start: seq, end: seq },
    shadowedSeqs: [seq],
    shadowedTokenCount,
    contaxisReplacement: {
      ...record,
      session: { ...owner, ...(cwd === undefined ? {} : { cwd }) },
      ...(representative === undefined ? {} : { representativeSeq: representative }),
    },
  }
  // A replayed price without its replacement leaves the node intact. DSH's meter
  // arms the new price for the immediately following event, superseding that claim.
  const [, replacement] = session.append([
    ['compaction/prune', price],
    [
      'tool/result',
      {
        ...current.data,
        message: { ...message, content },
      },
      {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs,
      },
    ],
  ])
  return replacement?.type === 'tool/result' ? replacement : undefined
}
