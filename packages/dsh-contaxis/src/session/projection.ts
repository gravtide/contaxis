import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import {
  deriveEventMessage,
  isSurfaceEligibleType,
  validateSurfaceMetadata,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { getLoggedMessage, sessionKeyFromHeader } from './session-log'
import { sameSessionKey, type SessionKey } from './sources'

export interface VisibleNode {
  readonly seq: number
  readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  readonly messageId: string
  readonly empty: boolean
  /** Image blocks in the logged message, counted in occurrence order. */
  readonly images: number
  /** Verified offloaded image occurrence indexes of this node, strictly increasing. */
  readonly offloaded: readonly number[]
  readonly sources: readonly number[]
  readonly replaced: readonly number[]
}

export interface SessionSnapshot {
  readonly key: SessionKey
  readonly revision: number
  readonly visible: readonly VisibleNode[]
  readonly replacements: number
  /** Verified `image/offload` projection events folded into this state. */
  readonly offloads: number
  readonly uncertain: boolean
}

export const sessionSnapshotSchemaVersion = 2

const positionSchema = z.int().nonnegative()
const sessionKeySchema = z.strictObject({
  id: z.string(),
  createdAt: positionSchema,
  version: positionSchema,
  cwd: z.string().optional(),
  isSeeded: z.boolean(),
  inheritedEventCount: positionSchema,
})
const nodeSchema = z
  .strictObject({
    seq: positionSchema,
    role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
    messageId: z.string(),
    empty: z.boolean(),
    images: positionSchema,
    offloaded: z.array(positionSchema),
    sources: z.array(positionSchema),
    replaced: z.array(positionSchema),
  })
  .refine(({ images, offloaded }) => {
    let previous = -1
    for (const index of offloaded) {
      if (index >= images || index <= previous) return false
      previous = index
    }
    return true
  }, 'Inconsistent offloaded image indexes')

function isEventSeq(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function checkedSources(seq: number, sources: readonly number[]): Set<number> | undefined {
  const distinct = new Set<number>()
  for (const source of sources) {
    if (!isEventSeq(source) || source >= seq || distinct.has(source)) return undefined
    distinct.add(source)
  }
  return distinct
}

export const snapshotSchema: z.ZodType<SessionSnapshot> = z
  .strictObject({
    key: sessionKeySchema,
    revision: positionSchema,
    visible: z.array(nodeSchema),
    replacements: positionSchema,
    offloads: positionSchema,
    uncertain: z.boolean(),
  })
  .refine(({ revision, visible, replacements, offloads }) => {
    if (replacements > revision || new Set(visible.map(({ seq }) => seq)).size !== visible.length) return false
    if (offloads === 0 && visible.some(({ offloaded }) => offloaded.length > 0)) return false
    return visible.every(({ seq, sources, replaced }) => {
      const cited = checkedSources(seq, sources)
      return seq < revision && cited !== undefined && new Set(replaced).size === replaced.length && replaced.every((prior) => cited.has(prior))
    })
  }, 'Inconsistent session snapshot')

export function initSnapshot(header: SessionHeader, inheritedEventCount: number): SessionSnapshot {
  return { key: sessionKeyFromHeader(header, inheritedEventCount), revision: 0, visible: [], replacements: 0, offloads: 0, uncertain: false }
}

function occurrenceCount(content: readonly ContentBlock[]): number {
  let images = 0
  for (const block of content) if (block.type === 'image') images += 1
  return images
}

export interface OffloadTarget {
  readonly seq: number
  readonly imageIndexes: readonly number[]
}

/** Read one `image/offload` payload by the host's durable projection rules. */
export function offloadTargets(data: unknown): OffloadTarget[] | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 1 || keys[0] !== 'targets') return undefined
  const targets = record['targets']
  if (!Array.isArray(targets) || targets.length === 0) return undefined
  const parsed: OffloadTarget[] = []
  const seen = new Set<number>()
  for (const target of targets) {
    if (typeof target !== 'object' || target === null || Array.isArray(target)) return undefined
    const fields = Object.keys(target)
    if (fields.length !== 2 || !fields.includes('seq') || !fields.includes('imageIndexes')) return undefined
    const seq = (target as Record<string, unknown>)['seq']
    const indexes = (target as Record<string, unknown>)['imageIndexes']
    if (typeof seq !== 'number' || !isEventSeq(seq) || seen.has(seq)) return undefined
    if (!Array.isArray(indexes) || indexes.length === 0) return undefined
    let previous = -1
    for (const index of indexes) {
      if (typeof index !== 'number' || !isEventSeq(index) || index <= previous) return undefined
      previous = index
    }
    seen.add(seq)
    parsed.push({ seq, imageIndexes: indexes as number[] })
  }
  return parsed
}

function applyOffload(state: SessionSnapshot, event: SessionEvent, seq: number): SessionSnapshot {
  const revision = seq + 1
  const invalid = { ...state, revision, uncertain: true }
  const targets = offloadTargets((event as { data?: unknown }).data)
  if (!targets) return invalid
  const updated = new Map<number, readonly number[]>()
  for (const target of targets) {
    if (target.seq < state.key.inheritedEventCount || target.seq >= seq) return invalid
    const node = state.visible.find(({ seq: visible }) => visible === target.seq)
    if (!node || (node.role !== 'user' && node.role !== 'tool')) return invalid
    if (target.imageIndexes.some((index) => index >= node.images || node.offloaded.includes(index))) return invalid
    updated.set(
      node.seq,
      [...node.offloaded, ...target.imageIndexes].sort((left, right) => left - right)
    )
  }
  return {
    ...state,
    revision,
    offloads: state.offloads + 1,
    visible: state.visible.map((node) => {
      const offloaded = updated.get(node.seq)
      return offloaded === undefined ? node : { ...node, offloaded }
    }),
  }
}

export function applyEvent(state: SessionSnapshot, event: SessionEvent): SessionSnapshot {
  if (state.uncertain || event.seq < state.revision) return state
  if (!isEventSeq(event.seq) || !Number.isSafeInteger(event.seq + 1)) return { ...state, uncertain: true }
  if ((event.type as string) === 'image/offload') return applyOffload(state, event, event.seq)
  if (!isSurfaceEligibleType(event.type)) return state

  const revision = event.seq + 1
  const uncertain = () => ({ ...state, revision, uncertain: true })
  let surfaceOp
  try {
    surfaceOp = validateSurfaceMetadata(event)
  } catch {
    return uncertain()
  }

  const message = getLoggedMessage(event)
  if (!surfaceOp || !message) return uncertain()
  const sources = event.sourceEventSeqs ?? []

  const node: VisibleNode = {
    seq: event.seq,
    role: message.role,
    messageId: message.id,
    empty: deriveEventMessage(event) === null,
    images: occurrenceCount(message.content),
    offloaded: [],
    sources: [...sources],
    replaced: [],
  }

  if (surfaceOp === 'append') return { ...state, revision, visible: [...state.visible, node] }

  const start = state.visible.findIndex(({ seq }) => seq === surfaceOp.startSeq)
  const end = state.visible.findIndex(({ seq }) => seq === surfaceOp.endSeq)
  if (start < 0 || end < start) return uncertain()

  const replaced = state.visible.slice(start, end + 1).map(({ seq }) => seq)
  const cited = new Set<number>(sources)
  if (!replaced.every((seq) => cited.has(seq))) return uncertain()

  return {
    ...state,
    revision,
    visible: [...state.visible.slice(0, start), { ...node, replaced }, ...state.visible.slice(end + 1)],
    replacements: state.replacements + 1,
  }
}

/** Check a fully caught-up fold against the reopened session's live surface. Plugins that change visible content keep the strict view. */
export function reconcileSnapshot(state: SessionSnapshot, session: Pick<Session, 'header' | 'inheritedEventCount' | 'surface'>): SessionSnapshot {
  if (state.uncertain) return state

  const { nodes, replaceGeneration, contentGeneration } = session.surface
  if (
    sameSessionKey(state.key, sessionKeyFromHeader(session.header, session.inheritedEventCount)) &&
    replaceGeneration === state.replacements &&
    contentGeneration === replaceGeneration &&
    state.offloads === 0 &&
    state.visible.every(({ offloaded }) => offloaded.length === 0) &&
    nodes.length === state.visible.length &&
    state.visible.every(({ seq }, index) => seq === nodes[index])
  ) {
    return state
  }
  return { ...state, uncertain: true }
}

/** The supported offloaded-image projection: every node's derived image marks match its verified indexes. */
function derivedMarksMatch(state: SessionSnapshot, session: Pick<Session, 'deriveMessages'>): boolean {
  try {
    const messages = session.deriveMessages()
    let index = 0
    for (const node of state.visible) {
      if (node.empty) continue
      const message = messages[index++]
      if (message?.role !== node.role || message.id !== node.messageId) return false
      const marked: number[] = []
      let occurrence = 0
      for (const block of message.content) {
        if (block.type !== 'image') continue
        if (block.offloaded === true) marked.push(occurrence)
        occurrence += 1
      }
      if (occurrence !== node.images || !isDeepStrictEqual(marked, node.offloaded)) return false
    }
    return index === messages.length
  } catch {
    return false
  }
}

/**
 * Structural view of the folded ledger: session key, both generations, node order and derived
 * image marks agree. It is only an early rejection or request-matching check; it does not prove
 * that each visible node's live projection equals its original plus the verified offload marks.
 */
export function reconcileStructuralSnapshot(
  state: SessionSnapshot,
  session: Pick<Session, 'header' | 'inheritedEventCount' | 'surface' | 'deriveMessages'>
): SessionSnapshot {
  if (state.uncertain) return state

  const { nodes, replaceGeneration, contentGeneration } = session.surface
  if (
    !sameSessionKey(state.key, sessionKeyFromHeader(session.header, session.inheritedEventCount)) ||
    replaceGeneration !== state.replacements ||
    contentGeneration !== replaceGeneration + state.offloads ||
    nodes.length !== state.visible.length ||
    !state.visible.every(({ seq }, index) => seq === nodes[index]) ||
    !derivedMarksMatch(state, session)
  ) {
    return { ...state, uncertain: true }
  }
  return state
}

function expectedImages(original: Message, offloaded: readonly number[]): Message | undefined {
  if (original.content.some((block) => block.type === 'image' && block.offloaded === true)) return undefined
  const selected = new Set(offloaded)
  let occurrence = 0
  let applied = 0
  const content = original.content.map((block): ContentBlock => {
    if (block.type !== 'image') return block
    const index = occurrence++
    if (!selected.has(index)) return block
    applied += 1
    return { ...block, offloaded: true }
  })
  if (applied === 0 || applied !== selected.size) return undefined
  return { ...original, content }
}

/**
 * Whether the live projection of one logged event is explained exactly by its verified offloaded
 * image indexes: an unchanged message, or only `offloaded: true` added to those image blocks.
 */
export function projectionExplained(session: Pick<Session, 'deriveEventMessage'>, event: SessionEvent, offloaded: readonly number[]): boolean {
  const original = deriveEventMessage(event)
  let derived: Message | null
  try {
    derived = session.deriveEventMessage(event)
  } catch {
    return false
  }
  if (offloaded.length === 0) return derived === original
  if (original === null || derived === null) return false
  const expected = expectedImages(original, offloaded)
  return expected !== undefined && isDeepStrictEqual(derived, expected)
}
