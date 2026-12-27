import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'

export interface CompactionSurface {
  readonly nodes: readonly SessionSeq[]
  readonly contentGeneration: number
}

const hostContextKinds: ReadonlySet<string> = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context'])

export function isHostContext(event: SessionEvent): boolean {
  return event.type === 'user/message' && event.surfaceOp === 'append' && event.data.role === 'user' && hostContextKinds.has(event.data.source.kind)
}

// Internal evidence on the exact Basic manual candidate, scoped to one invocation.
export const includesHostContext = Symbol('includesHostContext')

export function captureSurface(session: Session): CompactionSurface {
  return { nodes: [...session.surface.nodes], contentGeneration: session.surface.contentGeneration }
}

export function sameSurface(session: Session, surface: CompactionSurface): boolean {
  const current = session.surface
  return current.contentGeneration === surface.contentGeneration && sameSeqs(current.nodes, surface.nodes)
}

export function sameSeqs(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((seq, index) => seq === right[index])
}

export function containsRange(nodes: readonly SessionSeq[], range: readonly SessionSeq[]): boolean {
  const start = nodes.indexOf(range[0])
  return range.length > 0 && start >= 0 && sameSeqs(nodes.slice(start, start + range.length), range)
}

/** Read the requested positions only. Consecutive event seqs share one bounded read. */
async function* selectedEvents(session: Session, nodes: readonly SessionSeq[], signal: AbortSignal): AsyncGenerator<SessionEvent> {
  for (let i = 0; i < nodes.length;) {
    const first = nodes[i]
    let end = i + 1
    while (end < nodes.length && end - i < 32 && nodes[end] === first + (end - i)) end++
    signal.throwIfAborted()
    const events = await session.readEvents(SessionLogOffset(first), SessionLogOffset(first + end - i))
    signal.throwIfAborted()
    if (events.length !== end - i || events.some((event, index) => event.seq !== nodes[i + index])) {
      throw new Error('Compaction could not read the exact selected events')
    }
    yield* events
    i = end
  }
}

/** The host prepends only the initial system node, and omits null projections. */
export async function matchCompactionRegion(
  session: Session,
  surface: CompactionSurface,
  messages: readonly Message[],
  signal: AbortSignal,
  expected?: readonly SessionSeq[]
): Promise<{ shadowedSeqs: readonly SessionSeq[]; hasHostContext: boolean }> {
  const { nodes } = surface
  if (nodes.length === 0 || !sameSurface(session, surface)) throw new Error('Compaction surface changed before matching')
  let offset = 0
  const head = session.surface.systemNodes[0]
  const hasSystemHead = head?.seq === nodes[0]
  if (hasSystemHead) {
    for await (const event of selectedEvents(session, nodes.slice(0, 1), signal)) {
      const system = session.deriveEventMessage(event)
      if (system !== null) {
        if (system.role !== 'system' || !isDeepStrictEqual(system, messages[offset])) throw new Error('Compaction system head did not match')
        offset++
      }
    }
  }

  if (offset >= messages.length) throw new Error('Compaction has no selected messages')
  if (expected && (!containsRange(nodes, expected) || (hasSystemHead && expected[0] === head.seq))) {
    throw new Error('Compaction range does not match the ordered surface')
  }
  const scan = expected ?? nodes.slice(hasSystemHead ? 1 : 0)
  let count = 0
  let end = 0
  let firstHostContext = Infinity
  for await (const event of selectedEvents(session, scan, signal)) {
    const message = session.deriveEventMessage(event)
    count++
    if (!expected && offset === messages.length) {
      if (message === null) throw new Error('Compaction range has an ambiguous empty endpoint')
      break
    }
    if (!expected && firstHostContext === Infinity && isHostContext(event)) firstHostContext = count
    if (message === null) continue
    if (!isDeepStrictEqual(message, messages[offset])) throw new Error('Compaction messages did not match the selected surface')
    offset++
    end = count
  }
  if (offset !== messages.length || !sameSurface(session, surface)) throw new Error('Compaction selection changed or did not match the input')
  return { shadowedSeqs: expected ? [...expected] : scan.slice(0, end), hasHostContext: firstHostContext <= end }
}

export async function readCompactionEvent(session: Session, seq: number): Promise<SessionEvent | undefined> {
  const rows = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
  return rows.length === 1 && rows[0].seq === seq ? rows[0] : undefined
}

/** Match the public DSH compaction envelope's initial system message and selected replay. */
export function engineReplayMessages(session: Session, selected: readonly SessionSeq[]): readonly Message[] {
  const first = session.surface.nodes[0]
  const system = session.surface.systemNodes[0]
  const seqs = system?.seq === first ? [first, ...selected] : selected
  return Object.freeze(
    seqs.flatMap((seq) => {
      const event = session.eventAt(seq)
      if (!event) throw new Error('Manual compaction could not read a selected event')
      return session.deriveEventMessage(event) ?? []
    })
  )
}
