import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { readProjectionLedger, type ProjectionLedger } from '../session/offloads'
import { applyEvent, projectionExplained, reconcileStructuralSnapshot, type SessionSnapshot, type VisibleNode } from '../session/projection'
import { sessionKeyFromHeader } from '../session/session-log'
import { sameSessionKey, type SessionKey } from '../session/sources'

/** Caller-owned read permission for one proof round; the shared cache never widens it. */
export interface ProofReader {
  /** Whether this caller may read the original of one event in this purpose. */
  allows(seq: number): boolean
  read(seq: number): Promise<SessionEvent | undefined>
  /** Batched read; must refuse a range unless every seq in it is allowed for this caller. */
  readRange?(from: number, count: number): Promise<readonly SessionEvent[] | undefined>
}

/** Log events a transaction itself appended between its pinned proof and its commit check. */
export interface OwnedAdvance {
  readonly from: number
  readonly events: readonly { readonly seq: number; readonly type: string; readonly compactionId?: string }[]
}

const surfaceBrand: unique symbol = Symbol('contaxis.verified-surface')

/**
 * Complete proof that the live session surface is exactly the folded log ledger: both
 * generations, node order, derived image marks and every visible node's live projection
 * against its original event. Only this module constructs it.
 */
export interface SurfaceProof {
  readonly [surfaceBrand]: true
  readonly session: Session
  readonly key: SessionKey
  readonly through: number
  readonly replaceGeneration: number
  readonly contentGeneration: number
  readonly offloads: number
  readonly nodes: readonly SessionSeq[]
  readonly snapshot: SessionSnapshot
  /** Verified offloaded image indexes of a node at proof time. */
  indexes(seq: number): readonly number[]
}

interface NodeProof {
  readonly indexes: readonly number[]
  readonly messageId: string
  readonly derived: Message | null
}

interface LedgerCache {
  key: SessionKey | undefined
  readonly nodes: Map<number, NodeProof>
}

const nodeProofs = new WeakMap<Session, LedgerCache>()
const batchMinNodes = 16
const batchMaxCount = 64

function cacheOf(session: Session): LedgerCache {
  let cache = nodeProofs.get(session)
  if (!cache) {
    cache = { key: undefined, nodes: new Map() }
    nodeProofs.set(session, cache)
  }
  return cache
}

function derivedBySeq(session: Pick<Session, 'deriveMessages'>, visible: readonly VisibleNode[]): Map<number, Message | null> | undefined {
  try {
    const messages = session.deriveMessages()
    const bySeq = new Map<number, Message | null>()
    let index = 0
    for (const node of visible) bySeq.set(node.seq, node.empty ? null : (messages[index++] ?? null))
    if (index !== messages.length) return undefined
    return bySeq
  } catch {
    return undefined
  }
}

function cloneMessage(message: Message | null): Message | null {
  return message === null ? null : structuredClone(message)
}

function sameMessage(recorded: Message | null, current: Message | null | undefined): boolean {
  return current !== undefined && (recorded === current || isDeepStrictEqual(recorded, current))
}

function sameNodeProof(record: NodeProof, node: VisibleNode, derived: Message | null): boolean {
  return record.messageId === node.messageId && isDeepStrictEqual(record.indexes, node.offloaded) && sameMessage(record.derived, derived)
}

async function readNodes(access: ProofReader, nodes: readonly VisibleNode[], signal?: AbortSignal): Promise<Map<number, SessionEvent> | undefined> {
  const out = new Map<number, SessionEvent>()
  const seqs = nodes.map(({ seq }) => seq).sort((left, right) => left - right)
  const batched = seqs.length >= batchMinNodes && access.readRange !== undefined
  for (let at = 0; at < seqs.length;) {
    signal?.throwIfAborted()
    let end = at + 1
    if (batched) while (end < seqs.length && seqs[end] === seqs[end - 1] + 1 && end - at < batchMaxCount) end++
    const from = seqs[at]
    const count = end - at
    if (batched && count > 1) {
      const events = await access.readRange!(from, count)
      if (!events || events.length !== count || events.some((event, index) => event.seq !== from + index)) return undefined
      for (const event of events) out.set(event.seq, event)
    } else {
      for (let seq = from; seq < from + count; seq++) {
        const event = await access.read(seq)
        if (!event || event.seq !== seq) return undefined
        out.set(seq, event)
      }
    }
    at = end
  }
  return out
}

function basisHolds(session: Session, ledger: ProjectionLedger): boolean {
  return ledger.through === session.seq && !reconcileStructuralSnapshot(ledger.state, session).uncertain
}

/** The live basis at one entry; proof rounds never cross it without refusing or re-pinning. */
interface SessionBasis {
  readonly session: Session
  readonly seq: number
  readonly replaceGeneration: number
  readonly contentGeneration: number
  readonly nodes: readonly SessionSeq[]
}

function entryBasis(session: Session): SessionBasis {
  const { nodes, replaceGeneration, contentGeneration } = session.surface
  return { session, seq: session.seq, replaceGeneration, contentGeneration, nodes: [...nodes] }
}

function sameBasis(session: Session, basis: SessionBasis): boolean {
  const { nodes, replaceGeneration, contentGeneration } = session.surface
  return (
    basis.session === session &&
    session.seq === basis.seq &&
    replaceGeneration === basis.replaceGeneration &&
    contentGeneration === basis.contentGeneration &&
    nodes.length === basis.nodes.length &&
    basis.nodes.every((seq, index) => seq === nodes[index])
  )
}

function proofOf(session: Session, ledger: ProjectionLedger): SurfaceProof {
  const { nodes, replaceGeneration, contentGeneration } = session.surface
  return {
    [surfaceBrand]: true,
    session,
    key: ledger.state.key,
    through: ledger.through,
    replaceGeneration,
    contentGeneration,
    offloads: ledger.offloads,
    nodes: [...nodes],
    snapshot: ledger.state,
    indexes: (seq) => ledger.indexes(seq),
  }
}

/**
 * Verify the current surface against the folded log ledger. Without offloads the structural
 * check is the complete proof; with offloads every visible node must be readable by this
 * caller and its live projection must equal its original plus the verified marks. Evidence
 * callers pin the entry basis: any growth or basis change while the ledger or a node is read
 * refuses. The observer may follow a growing log, and then checks the attributed suffix itself
 * before publishing.
 */
export async function verifySurface(session: Session, access: ProofReader, signal?: AbortSignal, follow = false): Promise<SurfaceProof | undefined> {
  for (let round = 0; round < 4; round++) {
    if (signal?.aborted) return undefined
    const basis = entryBasis(session)
    let ledger: ProjectionLedger | undefined
    try {
      ledger = await readProjectionLedger(session, signal, basis.seq)
    } catch {
      return undefined
    }
    if (signal?.aborted) return undefined
    if (!ledger) {
      if (follow && session.seq !== basis.seq) continue
      return undefined
    }
    if (!sameBasis(session, basis) || ledger.through !== basis.seq || !basisHolds(session, ledger)) {
      if (follow) continue
      return undefined
    }
    const visible = ledger.state.visible
    const cache = cacheOf(session)
    if (!cache.key || !sameSessionKey(cache.key, ledger.state.key)) {
      cache.nodes.clear()
      cache.key = ledger.state.key
    }
    const live = new Set(visible.map(({ seq }) => seq))
    for (const seq of [...cache.nodes.keys()]) if (!live.has(seq)) cache.nodes.delete(seq)
    if (ledger.offloads > 0) {
      for (const node of visible) if (!access.allows(node.seq)) return undefined
      const derived = derivedBySeq(session, visible)
      if (!derived) return undefined
      const pending: VisibleNode[] = []
      for (const node of visible) {
        const record = cache.nodes.get(node.seq)
        if (
          record &&
          record.messageId === node.messageId &&
          isDeepStrictEqual(record.indexes, node.offloaded) &&
          sameMessage(record.derived, derived.get(node.seq) ?? null)
        )
          continue
        pending.push(node)
      }
      if (pending.length) {
        const events = await readNodes(access, pending, signal)
        if (!events || signal?.aborted) return undefined
        for (const node of pending) {
          const event = events.get(node.seq)
          if (!event || !projectionExplained(session, event, node.offloaded)) return undefined
          cache.nodes.set(node.seq, {
            indexes: [...node.offloaded],
            messageId: node.messageId,
            derived: cloneMessage(derived.get(node.seq) ?? null),
          })
        }
        if (signal?.aborted) return undefined
        if (!sameBasis(session, basis) || !basisHolds(session, ledger)) {
          if (follow) continue
          return undefined
        }
        const after = derivedBySeq(session, visible)
        if (!after) return undefined
        for (const node of visible) {
          const record = cache.nodes.get(node.seq)
          if (!record || !sameNodeProof(record, node, after.get(node.seq) ?? null)) return undefined
        }
      }
    }
    if (signal?.aborted) return undefined
    if (!sameBasis(session, basis) || !basisHolds(session, ledger)) {
      if (follow) continue
      return undefined
    }
    return proofOf(session, ledger)
  }
  return undefined
}

/**
 * Whether a proof still describes the live session, optionally across the exact log events its
 * owning transaction appended since the proof cursor. Never reads the log or the async surface.
 */
export function stillCurrent(proof: SurfaceProof, session: Session, advance?: OwnedAdvance): boolean {
  try {
    if (proof.session !== session) return false
    let state = proof.snapshot
    let cursor = proof.through
    const advanced = new Map<number, SessionEvent>()
    if (advance) {
      if (advance.from !== proof.through) return false
      for (const owned of advance.events) {
        if (owned.seq !== cursor) return false
        const event = session.eventAt(SessionSeq(owned.seq))
        if (!event || event.seq !== owned.seq || String(event.type) !== owned.type) return false
        const compactionId = (event.data as { compactionId?: unknown } | undefined)?.compactionId
        if (owned.compactionId !== undefined && compactionId !== owned.compactionId) return false
        state = applyEvent(state, event)
        advanced.set(event.seq, event)
        cursor += 1
      }
    }
    if (session.seq !== cursor) return false
    if (!sameSessionKey(proof.key, sessionKeyFromHeader(session.header, session.inheritedEventCount))) return false
    const reconciled = reconcileStructuralSnapshot(state, session)
    if (reconciled.uncertain) return false
    if (proof.offloads === 0 && reconciled.offloads === 0) return session.surface.contentGeneration === session.surface.replaceGeneration
    const derived = derivedBySeq(session, reconciled.visible)
    if (!derived) return false
    const cache = cacheOf(session)
    if (!cache.key || !sameSessionKey(cache.key, proof.key)) return false
    for (const node of reconciled.visible) {
      const current = derived.get(node.seq) ?? null
      const record = cache.nodes.get(node.seq)
      if (record && sameNodeProof(record, node, current)) continue
      const event = advanced.get(node.seq)
      if (!event || !projectionExplained(session, event, node.offloaded)) return false
    }
    return true
  } catch {
    return false
  }
}
