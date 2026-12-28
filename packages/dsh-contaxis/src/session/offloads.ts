import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { applyEvent, initSnapshot, offloadTargets, type SessionSnapshot } from './projection'

/** Verified offloaded image indexes of a visible node, from the caller's validated projection proof. */
export type OffloadIndexes = (seq: number) => readonly number[]

export const noOffload: OffloadIndexes = () => []

export function offloadLookup(snapshot: SessionSnapshot | undefined): OffloadIndexes {
  if (!snapshot || snapshot.uncertain) return noOffload
  const indexes = new Map(snapshot.visible.map(({ seq, offloaded }) => [seq, offloaded]))
  return (seq) => indexes.get(seq) ?? []
}

/**
 * The verified log ledger: accepted `image/offload` events folded through the real log,
 * plus the offloaded occurrence indexes of every targeted node, including retired ones.
 */
export interface ProjectionLedger {
  readonly offloads: number
  /** Folded through this log cursor. */
  readonly through: number
  readonly state: SessionSnapshot
  indexes(seq: number): readonly number[]
}

interface LedgerCache {
  offset: number
  state: SessionSnapshot
  readonly bySeq: Map<number, readonly number[]>
}

const caches = new WeakMap<Session, LedgerCache>()
const ledgerStep = 64

function agrees(session: Session, state: SessionSnapshot, offset: number): boolean {
  const { nodes, replaceGeneration, contentGeneration } = session.surface
  return (
    !state.uncertain &&
    offset === session.seq &&
    replaceGeneration === state.replacements &&
    contentGeneration === replaceGeneration + state.offloads &&
    nodes.length === state.visible.length &&
    state.visible.every(({ seq }, index) => seq === nodes[index])
  )
}

/**
 * Replay the session log once per session, then only its new suffix. A missing, uncertain or
 * disagreeing replay is never cached and reports no proof. A pinned `through` cursor limits the
 * fold to that basis: growth or a concurrent fold past it reports no proof without dropping
 * the verified prefix cache.
 */
export async function readProjectionLedger(session: Session, signal?: AbortSignal, through: number = session.seq): Promise<ProjectionLedger | undefined> {
  if (through > session.seq) return undefined
  let cache = caches.get(session)
  if (!cache) {
    cache = { offset: 0, state: initSnapshot(session.header, session.inheritedEventCount), bySeq: new Map() }
    caches.set(session, cache)
  }
  for (;;) {
    if (signal?.aborted) return undefined
    if (cache.offset < through) {
      const start = cache.offset
      const end = Math.min(through, start + ledgerStep)
      let events: readonly SessionEvent[]
      try {
        events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(end))
      } catch {
        caches.delete(session)
        return undefined
      }
      if (signal?.aborted) return undefined
      if (events.length !== end - start || events.some((event, index) => event.seq !== start + index)) {
        caches.delete(session)
        return undefined
      }
      for (const event of events) {
        const before = cache.state
        const next = applyEvent(before, event)
        if (next.uncertain) {
          caches.delete(session)
          return undefined
        }
        if (next.offloads === before.offloads + 1) {
          for (const target of offloadTargets((event as { data?: unknown }).data) ?? []) {
            cache.bySeq.set(
              target.seq,
              [...(cache.bySeq.get(target.seq) ?? []), ...target.imageIndexes].sort((left, right) => left - right)
            )
          }
        }
        cache.state = next
        cache.offset = Math.max(cache.offset, event.seq + 1)
      }
      continue
    }
    if (cache.offset !== through || session.seq !== through) return undefined
    if (!agrees(session, cache.state, cache.offset)) {
      caches.delete(session)
      return undefined
    }
    const state = cache.state
    const bySeq = cache.bySeq
    return {
      offloads: state.offloads,
      through: cache.offset,
      state,
      indexes: (seq) => bySeq.get(seq) ?? [],
    }
  }
}
