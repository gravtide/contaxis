import type {} from '@deepseek-ai/dsh-compaction'
import { deriveEventMessage, SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { handoffModel, handoffProvider, parseHandoffManifest, verifyHandoff, type HandoffSource } from '../../compaction/handoff'
import { extractTextBlocks, historyToolName } from '../../recovery/evidence'
import { readRecallEvent } from '../../recovery/recall'
import { readUserOccurrence } from '../../session/decisions'
import { ledgerCurrent, readProjectionLedger, type ProjectionLedger } from '../../session/offloads'
import { applyEvent, initSnapshot, projectionExplained, reconcileVerifiedSnapshot, type SessionSnapshot } from '../../session/projection'
import { getLoggedMessage } from '../../session/session-log'
import type { SourceSpan } from '../../session/sources'
import { checkpointClosing, checkpointOpening } from './engine-checkpoint'
import { readToolReplacement } from '../local/tool-replacement'
import { lateQuestionKind, questionToolName } from '../questions/question-data'
import { questionServiceFor } from '../questions/question-service'

type Original = SessionEvent<'user/message' | 'assistant/message' | 'tool/result' | 'system/message' | 'developer/message'>
type ToolResult = SessionEvent<'tool/result'>
type Checkpoint = SessionEvent<'user/message'>
type EventReader = (seq: number) => Promise<SessionEvent | undefined>

const stepEvidenceLimit = 256
const checkpointDepthLimit = 64

interface CheckpointReplay {
  offset: number
  surface: SessionSnapshot
  readonly shadowed: Map<number, readonly number[]>
}

const checkpointReplays = new WeakMap<Session, CheckpointReplay>()

function evidenceReader(session: Session, signal?: AbortSignal): EventReader {
  const reads = new Map<number, Promise<SessionEvent | undefined>>()
  return (seq) => {
    signal?.throwIfAborted()
    if (seq < session.inheritedEventCount) return Promise.resolve(undefined)
    const cached = reads.get(seq)
    if (cached) return cached
    const pending = readRecallEvent(session, seq)
    reads.set(seq, pending)
    return pending
  }
}

export function matchesSurface(session: Session, seqs: readonly number[]): boolean {
  const { nodes } = session.surface
  const index = nodes.indexOf(SessionSeq(seqs[0]))
  return index >= 0 && seqs.every((seq, offset) => nodes[index + offset] === seq)
}

interface VerifiedNodes {
  readonly through: number
  readonly replacements: number
  readonly offloads: number
  readonly count: number
}

const verifiedSurfaceNodes = new WeakMap<Session, VerifiedNodes>()

/**
 * The current log ledger, only when its offloaded indexes explain the live surface, the derived
 * image marks agree with them, and every visible node's live projection is exactly its original
 * plus those marks.
 */
async function verifiedLedger(session: Session, signal?: AbortSignal): Promise<ProjectionLedger | undefined> {
  const ledger = await readProjectionLedger(session, signal)
  if (!ledger || !ledgerCurrent(session, ledger) || reconcileVerifiedSnapshot(ledger.state, session).uncertain) return undefined
  const mark = verifiedSurfaceNodes.get(session)
  if (
    mark?.through === ledger.through &&
    mark.replacements === ledger.replacements &&
    mark.offloads === ledger.offloads &&
    mark.count === ledger.state.visible.length
  ) {
    return ledger
  }
  const read = evidenceReader(session, signal)
  for (const node of ledger.state.visible) {
    const event = await read(node.seq)
    if (!event || !projectionExplained(session, event, node.offloaded)) return undefined
  }
  if (signal?.aborted) return undefined
  verifiedSurfaceNodes.set(session, {
    through: ledger.through,
    replacements: ledger.replacements,
    offloads: ledger.offloads,
    count: ledger.state.visible.length,
  })
  return ledger
}

function sameOrder(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((seq, index) => seq === right[index])
}

/** Check persisted claims against actual positional replacements. Extend only the unvisited log prefix. */
async function shadowedAt(session: Session, checkpoint: Checkpoint, signal?: AbortSignal): Promise<readonly number[] | undefined> {
  let replay = checkpointReplays.get(session)
  if (!replay) {
    replay = { offset: 0, surface: initSnapshot(session.header, session.inheritedEventCount), shadowed: new Map() }
    checkpointReplays.set(session, replay)
  }
  while (replay.offset <= checkpoint.seq && !replay.surface.uncertain) {
    signal?.throwIfAborted()
    const start = replay.offset
    const end = Math.min(checkpoint.seq + 1, start + stepEvidenceLimit)
    const events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(end))
    signal?.throwIfAborted()
    if (start !== replay.offset) continue
    if (events.length !== end - start || events.some((event, index) => event.seq !== start + index)) return undefined
    for (const event of events) {
      replay.surface = applyEvent(replay.surface, event)
      if (replay.surface.uncertain) break
      if (event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint' && event.surfaceOp !== 'append') {
        const replacement = replay.surface.visible.find((node) => node.seq === event.seq)
        if (replacement?.replaced.length) replay.shadowed.set(event.seq, replacement.replaced)
      }
    }
    replay.offset = end
  }
  if (!replay.surface.uncertain) return replay.shadowed.get(checkpoint.seq)
}

async function checkpointRecord(session: Session, event: Checkpoint, read: EventReader, signal?: AbortSignal) {
  if (event.surfaceOp === 'append' || event.data.role !== 'user' || event.data.source.kind !== 'compact-checkpoint' || !event.sourceEventSeqs?.length)
    return undefined
  const { compactionId, sourceCommandId } = event.data.source
  const { startSeq, endSeq } = event.surfaceOp
  const [start, summary, end] = await Promise.all([read(event.sourceEventSeqs[0]), read(event.seq - 1), read(event.seq + 1)])
  if (
    typeof compactionId !== 'string' ||
    !compactionId ||
    start?.type !== 'compaction/start' ||
    summary?.type !== 'compaction/summary' ||
    end?.type !== 'compaction/end' ||
    start.seq >= summary.seq ||
    start.data.turn !== end.data.turn ||
    end.data.error !== undefined ||
    [start, summary, end].some(({ data }) => data.compactionId !== compactionId || data.sourceCommandId !== sourceCommandId) ||
    summary.data.provider !== handoffProvider ||
    summary.data.model !== handoffModel ||
    summary.data.llmStreamCall !== undefined ||
    summary.data.shadowedRange.start !== startSeq ||
    summary.data.shadowedRange.end !== endSeq
  )
    return undefined
  const shadowed = await shadowedAt(session, event, signal)
  if (
    !shadowed ||
    shadowed.some((seq) => seq < session.inheritedEventCount || seq >= start.seq) ||
    !sameOrder(shadowed, summary.data.shadowedSeqs) ||
    !sameOrder(event.sourceEventSeqs, [start.seq, summary.seq, ...shadowed])
  )
    return undefined
  const { summary: body, rawOutput } = summary.data
  const [opening, text, closing] = event.data.content
  if (
    body.length !== 1 ||
    body[0].type !== 'text' ||
    event.data.content.length !== 3 ||
    opening.type !== 'text' ||
    opening.text !== checkpointOpening ||
    text.type !== 'text' ||
    text.text !== body[0].text ||
    closing.type !== 'text' ||
    closing.text !== checkpointClosing ||
    session.deriveEventMessage(event) !== event.data
  )
    return undefined
  const manifest = parseHandoffManifest(rawOutput)
  if (manifest) return { shadowed, text: text.text, rawOutput, manifest }
}

async function originalResult(session: Session, read: EventReader, current: ToolResult): Promise<ToolResult | undefined> {
  let event = current
  let originalSeq = event.seq
  while (event.surfaceOp !== 'append') {
    const source = await readToolReplacement(session, event)
    if (!source || (event !== current && source.originalSeq !== originalSeq)) return undefined
    originalSeq = SessionSeq(source.originalSeq)
    const prior = await read(event.surfaceOp.startSeq)
    if (prior?.type !== 'tool/result' || prior.seq >= event.seq || session.deriveEventMessage(event) !== event.data.message) return undefined
    event = prior
  }
  if (event.seq === originalSeq) return event
}

async function previousStepTurn(session: Session, seq: number): Promise<number | undefined> {
  const start = Math.max(session.inheritedEventCount, seq - stepEvidenceLimit)
  const events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(seq))
  if (events.length !== seq - start) return undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.seq !== start + index) return undefined
    if (event.type === 'step/start') return positiveInteger(event.data.turn) ? event.data.turn : undefined
    if (event.type === 'turn/start' || event.type === 'step/end' || event.type === 'turn/end' || event.type === 'session/end-seed') return undefined
  }
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

async function hasClosedToolStep(session: Session, result: ToolResult): Promise<boolean> {
  const start = result.seq + 1
  const end = Math.min(session.seq, start + stepEvidenceLimit)
  const events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(end))
  if (events.length !== end - start) return false
  for (const [index, event] of events.entries()) {
    if (event.seq !== start + index) return false
    if (event.type === 'step/end') return event.data.turn === result.data.turn && event.data.step === result.data.step
    if (
      event.type === 'turn/end' ||
      event.type === 'step/start' ||
      event.type === 'session/end-seed' ||
      event.type === 'tool/call' ||
      (event.type === 'tool/result' && event.surfaceOp === 'append')
    )
      return false
  }
  return false
}

async function extractSources(
  session: Session,
  events: readonly Original[],
  read: EventReader,
  signal: AbortSignal | undefined,
  verifyQuestions: boolean,
  verifiedLegacy = new Set<number>()
): Promise<HandoffSource[] | undefined> {
  const sources: HandoffSource[] = []
  let group: SessionEvent<'assistant/message'> | undefined
  const pending = new Map<string, { name: string; arguments: string }>()
  for (const event of events) {
    signal?.throwIfAborted()
    const message = getLoggedMessage(event)
    if (!message) return undefined
    if (session.deriveEventMessage(event) !== deriveEventMessage(event)) return undefined
    if (pending.size && event.type !== 'tool/result') return undefined
    switch (event.type) {
      case 'system/message':
      case 'developer/message':
        if (message.content.length) return undefined
        break
      case 'user/message': {
        if (
          event.data.role !== 'user' ||
          (event.data.source.kind !== 'user' && event.data.source.kind !== lateQuestionKind) ||
          event.sourceEventSeqs ||
          event.data.content.some((block) => block.type !== 'text')
        ) {
          return undefined
        }
        const turn = await previousStepTurn(session, event.seq)
        if (turn === undefined) return undefined
        if (event.data.source.kind === lateQuestionKind) {
          const question = verifyQuestions && (await questionServiceFor(session)?.late(session, event, signal))
          if (!question) return undefined
          sources.push(...extractTextBlocks(message, { seq: event.seq, turn, role: 'user' }).map((source) => ({ ...source, question })))
        } else {
          const occurrence = await readUserOccurrence(session, event, signal)
          if (!occurrence) return undefined
          const { replay } = occurrence
          sources.push(...extractTextBlocks(message, { seq: event.seq, turn, role: 'user', ...(replay && { userReplay: replay }) }))
        }
        break
      }
      case 'assistant/message': {
        const { turn, step, interrupted } = event.data
        if (
          event.data.message.role !== 'assistant' ||
          event.data.message.source.kind !== 'model' ||
          !positiveInteger(turn) ||
          !positiveInteger(step) ||
          interrupted
        )
          return undefined
        for (const block of event.data.message.content) {
          if (block.type === 'text' || block.type === 'reasoning') continue
          if (block.type !== 'tool-call' || !block.id || !block.name || pending.has(block.id)) return undefined
          pending.set(block.id, block)
        }
        if (pending.size) group = event
        sources.push(...extractTextBlocks(message, { seq: event.seq, turn, role: 'assistant' }))
        break
      }
      case 'tool/result': {
        const { turn, step, message } = event.data
        const id = message.toolCallId
        const declared = pending.get(id)
        const cited = event.sourceEventSeqs
        if (
          group?.data.turn !== turn ||
          group.data.step !== step ||
          !declared ||
          cited?.length !== 1 ||
          cited[0] <= group.seq ||
          cited[0] >= event.seq ||
          message.role !== 'tool' ||
          message.source.kind !== 'tool' ||
          message.source.callId !== id ||
          typeof message.isError !== 'boolean' ||
          message.content.some((block) => block.type !== 'text')
        )
          return undefined
        const call = await read(cited[0])
        if (
          call?.type !== 'tool/call' ||
          call.data.callId !== id ||
          call.data.turn !== turn ||
          call.data.step !== step ||
          call.data.name !== declared.name ||
          call.data.arguments !== declared.arguments
        )
          return undefined
        pending.delete(id)
        if (pending.size === 0 && !(await hasClosedToolStep(session, event))) return undefined
        // A retrieval is a new transport for an older source. Do not reindex
        // its body as another original or quote it through a checkpoint.
        if (call.data.name !== historyToolName) {
          const blocks = extractTextBlocks(message, { seq: event.seq, turn, role: 'tool', toolName: call.data.name, isError: message.isError })
          if (verifyQuestions && call.data.name === questionToolName && !message.isError) {
            const question = await questionServiceFor(session)?.result(session, event, signal)
            if (question && blocks.length === 1) sources.push({ ...blocks[0], question })
            else if (verifiedLegacy.has(event.seq)) sources.push(...blocks)
            else return undefined
          } else sources.push(...blocks)
        }
        break
      }
    }
  }
  return pending.size === 0 ? sources : undefined
}

async function expandOriginals(
  session: Session,
  seqs: readonly number[],
  read: EventReader,
  signal: AbortSignal | undefined,
  depth = 0,
  verifiedLegacy = new Set<number>()
): Promise<Original[] | undefined> {
  if (depth >= checkpointDepthLimit) return undefined
  const events: Original[] = []
  for (const seq of seqs) {
    const event = await read(seq)
    if (event?.type === 'tool/result') {
      const original = await originalResult(session, read, event)
      if (!original) return undefined
      events.push(original)
    } else if (event?.type === 'user/message' && event.surfaceOp !== 'append') {
      const expanded = await expandCheckpoint(session, event, read, signal, depth + 1)
      if (!expanded) return undefined
      for (const original of expanded.originals) events.push(original)
      for (const original of expanded.verifiedLegacy) verifiedLegacy.add(original)
    } else if (
      event?.surfaceOp === 'append' &&
      (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'system/message' || event.type === 'developer/message')
    ) {
      events.push(event)
    } else return undefined
  }
  if (!events.some((event, index) => index > 0 && event.seq <= events[index - 1].seq)) return events
}

async function expandCheckpoint(
  session: Session,
  event: Checkpoint,
  read: EventReader,
  signal: AbortSignal | undefined,
  depth: number,
  target?: Pick<SourceSpan, 'seq' | 'block'>
) {
  const checkpoint = await checkpointRecord(session, event, read, signal)
  if (!checkpoint || (target && !checkpoint.manifest.sources.some(({ role, seq, block }) => role === 'tool' && seq === target.seq && block === target.block))) {
    return undefined
  }
  const verifiedLegacy = new Set<number>()
  const originals = await expandOriginals(session, checkpoint.shadowed, read, signal, depth, verifiedLegacy)
  if (!originals) return undefined
  const legacy = checkpoint.manifest.schema !== 'contaxis-handoff/4'
  const sources = await extractSources(session, originals, read, signal, !legacy, verifiedLegacy)
  if (!sources || !verifyHandoff(checkpoint.text, checkpoint.rawOutput, sources)) return undefined
  // A previously published legacy recipe may be reused as history without elevating its question text.
  if (legacy) {
    for (const source of sources) if (source.toolName === questionToolName) verifiedLegacy.add(source.seq)
  }
  return { originals, sources, verifiedLegacy }
}

/** Rebuild one currently visible checkpoint. A target filters by original tool position. */
export async function readCheckpointEvidence(
  session: Session,
  seq: number,
  signal?: AbortSignal,
  target?: Pick<SourceSpan, 'seq' | 'block'>
): Promise<readonly HandoffSource[] | undefined> {
  if (signal?.aborted || session.header.version !== SESSION_FORMAT_VERSION || !(await verifiedLedger(session, signal)) || !matchesSurface(session, [seq]))
    return undefined
  const { contentGeneration } = session.surface
  const read = evidenceReader(session, signal)
  try {
    const event = await read(seq)
    if (event?.type !== 'user/message' || event.data.source.kind !== 'compact-checkpoint') return undefined
    const expanded = await expandCheckpoint(session, event, read, signal, 1, target)
    if (!signal?.aborted && session.surface.contentGeneration === contentGeneration && matchesSurface(session, [seq])) return expanded?.sources
  } catch {
    // An incomplete checkpoint does not authorize historical retrieval.
  }
}

/** Read trusted original text in the order of a contiguous current surface range. */
export async function extractEvidence(session: Session, seqs: readonly number[], signal?: AbortSignal): Promise<readonly HandoffSource[] | undefined> {
  const selection = [...seqs]
  if (
    signal?.aborted ||
    !selection.length ||
    session.header.version !== SESSION_FORMAT_VERSION ||
    !(await verifiedLedger(session, signal)) ||
    selection.some((seq) => !Number.isSafeInteger(seq) || Object.is(seq, -0) || seq < session.inheritedEventCount) ||
    !matchesSurface(session, selection)
  )
    return undefined
  const { contentGeneration } = session.surface
  const read = evidenceReader(session, signal)
  try {
    const verifiedLegacy = new Set<number>()
    const events = await expandOriginals(session, selection, read, signal, 0, verifiedLegacy)
    if (!events) return undefined
    const sources = await extractSources(session, events, read, signal, true, verifiedLegacy)
    if (!signal?.aborted && session.surface.contentGeneration === contentGeneration && matchesSurface(session, selection)) return sources
  } catch {
    // A changing, cancelled, or unavailable source view cannot authorize a cut.
  }
}

const retainedBlockTypes: ReadonlySet<string> = new Set(['text', 'image', 'file'])

/**
 * Read the verified text blocks of an ordinary user message whose remaining blocks cannot be compiled.
 * The node stays in place; only its text evidence joins retained-side cross-boundary checks.
 */
export async function extractRetainedUserEvidence(session: Session, seq: number, signal?: AbortSignal): Promise<readonly HandoffSource[] | undefined> {
  if (signal?.aborted || session.header.version !== SESSION_FORMAT_VERSION) return undefined
  const ledger = await verifiedLedger(session, signal)
  if (!ledger) return undefined
  const { contentGeneration } = session.surface
  const event = await readRecallEvent(session, seq)
  if (
    event?.type !== 'user/message' ||
    event.surfaceOp !== 'append' ||
    event.data.role !== 'user' ||
    event.data.source.kind !== 'user' ||
    event.sourceEventSeqs ||
    !event.data.content.some((block) => block.type !== 'text') ||
    !event.data.content.every((block) => retainedBlockTypes.has(block.type)) ||
    !projectionExplained(session, event, ledger.indexes(seq)) ||
    !matchesSurface(session, [seq])
  )
    return undefined
  const message = getLoggedMessage(event)
  if (!message) return undefined
  const turn = await previousStepTurn(session, seq)
  if (turn === undefined) return undefined
  const occurrence = await readUserOccurrence(session, event, signal)
  if (!occurrence) return undefined
  const { replay } = occurrence
  if (signal?.aborted || session.surface.contentGeneration !== contentGeneration || !matchesSurface(session, [seq])) return undefined
  return extractTextBlocks(message, { seq, turn, role: 'user', ...(replay && { userReplay: replay }) })
}
