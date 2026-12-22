import type {} from '@deepseek-ai/dsh-compaction-basic'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type Session, type SessionEvent, type SessionEventInput } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { renderResultPage } from '../../context/paging'
import { formatRecallSpan, readOriginalCall, readRecallEvent } from '../../recovery/recall'
import { sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey, type SourceSpan } from '../../session/sources'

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

// Cache only verification of the immutable log event, scoped to this open Session.
const retainedProofs = new WeakMap<Session, WeakMap<ToolResult, Promise<boolean>>>()

function matchesExcerpt(text: string, points: readonly string[], spans: readonly SourceSpan[], slices: readonly string[]): boolean {
  if (spans[0].start !== 0 || spans.at(-1)?.end !== points.length) return false
  let end = 0
  let output = 0
  let lines = 0
  for (const [index, span] of spans.entries()) {
    if (span.block !== 0 || span.start < end) return false
    if (span.start > end) {
      if (points[end - 1] !== '\n' || points[span.start - 1] !== '\n') return false
      const omitted = points.slice(end, span.start).filter((point) => point === '\n').length
      // The DSH read envelope has three lines before the first numbered file line.
      const first = lines - 3 + 1
      if (first < 1) return false
      const marker = `[Contaxis: omitted ${omitted} lines (${first}-${first + omitted - 1}) from event #${span.seq}.]\n`
      if (!text.startsWith(marker, output)) return false
      output += marker.length
      lines += omitted
    }
    const slice = slices[index]
    if (!text.startsWith(slice, output)) return false
    output += slice.length
    for (const point of slice) if (point === '\n') lines++
    end = span.end
  }
  return output === text.length
}

interface OriginalRead {
  readonly seq: number
  read(): Promise<SessionEvent | undefined>
}

function readOriginalOnce(session: Session, seq: number): OriginalRead {
  let pending: Promise<SessionEvent | undefined> | undefined
  return { seq, read: () => (pending ??= readRecallEvent(session, seq)) }
}

async function verifyRetained(session: Session, replacement: ToolResult, retained: readonly SourceSpan[], source: OriginalRead): Promise<boolean> {
  const original = await source.read()
  if (original?.type !== 'tool/result' || original.surfaceOp !== 'append') return false
  const { data } = original
  if (
    data.turn !== replacement.data.turn ||
    data.step !== replacement.data.step ||
    data.message.isError !== false ||
    data.message.id !== replacement.data.message.id ||
    data.message.toolCallId !== replacement.data.message.toolCallId
  ) {
    return false
  }

  const sourceBlocks = new Map<number, string[]>()
  const slices: string[] = []
  for (const span of retained) {
    let points = sourceBlocks.get(span.block)
    if (!points) {
      const block = data.message.content[span.block]
      if (block?.type !== 'text') return false
      points = Array.from(block.text)
      sourceBlocks.set(span.block, points)
    }
    if (Object.is(span.start, -0) || span.end > points.length) return false
    slices.push(points.slice(span.start, span.end).join(''))
  }

  const [base, ...recalls] = replacement.data.message.content
  const recallCount = recalls.length / 2
  if (base?.type !== 'text' || !Number.isInteger(recallCount) || recallCount > retained.length) return false

  const baseCount = retained.length - recallCount
  if (baseCount > 0 && !(baseCount === 1 && base.text === slices[0])) {
    const points = sourceBlocks.get(0)
    const page = points && renderResultPage(original.seq, points, retained.slice(0, baseCount))
    if (!points || (!(page?.omitted.length && page.text === base.text) && !matchesExcerpt(base.text, points, retained.slice(0, baseCount), slices)))
      return false
  }
  if (recallCount > 0) {
    const call = await readOriginalCall(session, original.seq, original.sourceEventSeqs, data.message.toolCallId)
    const time = new Date(original.time)
    if (!call || call.data.turn !== data.turn || call.data.step !== data.step || !Number.isFinite(time.getTime())) return false
    for (let index = 0; index < recallCount; index++) {
      const [header, body] = recalls.slice(index * 2, index * 2 + 2)
      const span = retained[baseCount + index]
      const expectedHeader = `\nHistorical tool evidence from ${call.data.name} at ${time.toISOString()}, ${formatRecallSpan(span)}:\n`
      if (header.type !== 'text' || header.text !== expectedHeader || body.type !== 'text' || body.text !== slices[baseCount + index]) return false
    }
  }

  // Verify the prior retained claims while the original is available. Later
  // lookups of this replacement chain can reuse the event proofs individually.
  if (replacement.surfaceOp !== 'append' && replacement.surfaceOp.startSeq !== original.seq) {
    const previous = await readRecallEvent(session, replacement.surfaceOp.startSeq)
    if (previous?.type !== 'tool/result' || (await readVerifiedReplacement(session, previous, source))?.originalSeq !== original.seq) return false
  }
  return true
}

async function hasRetainedProof(session: Session, event: ToolResult, retained: readonly SourceSpan[], original: OriginalRead): Promise<boolean> {
  let proofs = retainedProofs.get(session)
  if (!proofs) retainedProofs.set(session, (proofs = new WeakMap()))
  let proof = proofs.get(event)
  if (!proof) {
    proof = verifyRetained(session, event, retained, original).catch(() => false)
    proofs.set(event, proof)
  }
  const verified = await proof
  if (!verified && proofs.get(event) === proof) proofs.delete(event)
  return verified
}

export function readToolReplacement(session: Session, event: ToolResult): Promise<ToolReplacementSource | undefined> {
  return readVerifiedReplacement(session, event)
}

async function readVerifiedReplacement(session: Session, event: ToolResult, original?: OriginalRead): Promise<ToolReplacementSource | undefined> {
  if (event.surfaceOp === 'append' || event.seq < 1) return undefined
  let price: SessionEvent | undefined
  let committed: ToolResult | undefined
  try {
    const events = await session.readEvents(SessionLogOffset(event.seq - 1), SessionLogOffset(event.seq + 1))
    if (events.length === 2 && events[1].type === 'tool/result' && isDeepStrictEqual(events[1], event)) {
      price = events[0]
      committed = events[1]
    }
  } catch {
    return undefined
  }
  if (!committed || !matchesToolReplacementPrice(event, price)) return undefined
  if (!('contaxisReplacement' in price.data)) return undefined
  const parsed = metadata.safeParse(price.data.contaxisReplacement)
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  if (!parsed.success || parsed.data.outputSeq !== event.seq || !sameSessionKey(parsed.data.session, key)) return undefined
  const { originalSeq, representativeSeq, retained } = parsed.data
  if (
    !event.sourceEventSeqs?.some((seq) => seq === originalSeq) ||
    originalSeq < session.inheritedEventCount ||
    originalSeq > event.surfaceOp.startSeq ||
    event.surfaceOp.startSeq >= event.seq ||
    !event.sourceEventSeqs?.includes(event.surfaceOp.startSeq) ||
    retained.some(({ seq }) => seq !== originalSeq) ||
    (representativeSeq !== undefined && (representativeSeq >= event.seq || representativeSeq === originalSeq))
  )
    return undefined
  if (retained.length) {
    try {
      if (session.deriveEventMessage(committed) !== committed.data.message) return undefined
    } catch {
      return undefined
    }
    const source = original?.seq === originalSeq ? original : readOriginalOnce(session, originalSeq)
    if (!(await hasRetainedProof(session, committed, retained, source))) return undefined
  }
  return { originalSeq, ...(representativeSeq === undefined ? {} : { representativeSeq }), retained }
}

/** Replace distinct still-current results with a price immediately before each replacement, in one batch. */
export function replaceToolResults(
  session: Session,
  meter: Pick<TokenMeter, 'estimateMessage'>,
  replacements: readonly ToolReplacement[]
): ToolResult[] | undefined {
  if (replacements.length === 0) return []
  const generation = session.surface.contentGeneration
  const firstSeq = session.seq
  const nodes = new Set<number>(session.surface.nodes)
  const visible = new Set(session.deriveMessages())
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  const inputs: SessionEventInput[] = []
  const currentSeqs = new Set(replacements.map(({ current }) => current.seq))
  if (currentSeqs.size !== replacements.length) return undefined

  for (const { current, content, expectedGeneration, originalSeq, representativeSeq, retained } of replacements) {
    const { seq } = current
    if (generation !== expectedGeneration || !nodes.has(seq)) return undefined
    const message = session.deriveEventMessage(current)
    if (message?.role !== 'tool' || !visible.has(message)) return undefined
    const source = metadata.safeParse({
      version: 1,
      session: key,
      outputSeq: firstSeq + inputs.length + 1,
      originalSeq,
      ...(representativeSeq === undefined ? {} : { representativeSeq }),
      retained,
    })
    if (
      !source.success ||
      originalSeq < session.inheritedEventCount ||
      originalSeq > seq ||
      retained.some((span) => span.seq !== originalSeq) ||
      (representativeSeq !== undefined &&
        (representativeSeq >= firstSeq || representativeSeq === originalSeq || currentSeqs.has(SessionSeq(representativeSeq))))
    )
      return undefined
    const shadowedTokenCount = meter.estimateMessage(message)
    if (!Number.isSafeInteger(shadowedTokenCount) || shadowedTokenCount < 0) return undefined
    const {
      session: { cwd, ...owner },
      representativeSeq: representative,
      ...record
    } = source.data
    const sourceEventSeqs = originalSeq === seq ? [seq] : [SessionSeq(originalSeq), seq]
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
    inputs.push(
      ['compaction/prune', price],
      [
        'tool/result',
        { ...current.data, message: { ...message, content } },
        {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
          sourceEventSeqs,
        },
      ]
    )
  }
  if (session.surface.contentGeneration !== generation || session.seq !== firstSeq) return undefined
  const committed = session.append(inputs).filter((event): event is ToolResult => event.type === 'tool/result')
  for (const [index, event] of committed.entries()) {
    if (replacements[index].retained.length) void readToolReplacement(session, event)
  }
  return committed
}

/** Replace one still-current result and price the shadowed node in the same in-memory append. */
export function replaceToolResult(session: Session, meter: Pick<TokenMeter, 'estimateMessage'>, replacement: ToolReplacement): ToolResult | undefined {
  return replaceToolResults(session, meter, [replacement])?.[0]
}
