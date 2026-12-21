import {
  deriveEventMessage,
  isSurfaceEligibleType,
  validateSurfaceMetadata,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { getLoggedMessage, sessionKeyFromHeader } from './session-log'
import { sameSessionKey, type SessionKey } from './sources'

export interface VisibleNode {
  readonly seq: number
  readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  readonly messageId: string
  readonly empty: boolean
  readonly sources: readonly number[]
  readonly replaced: readonly number[]
}

export interface SessionSnapshot {
  readonly key: SessionKey
  readonly revision: number
  readonly visible: readonly VisibleNode[]
  readonly replacements: number
  readonly uncertain: boolean
}

const positionSchema = z.int().nonnegative()
const sessionKeySchema = z.strictObject({
  id: z.string(),
  createdAt: positionSchema,
  version: positionSchema,
  cwd: z.string().optional(),
  isSeeded: z.boolean(),
  inheritedEventCount: positionSchema,
})
const nodeSchema = z.strictObject({
  seq: positionSchema,
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  messageId: z.string(),
  empty: z.boolean(),
  sources: z.array(positionSchema),
  replaced: z.array(positionSchema),
})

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
    uncertain: z.boolean(),
  })
  .refine(({ revision, visible, replacements }) => {
    if (replacements > revision || new Set(visible.map(({ seq }) => seq)).size !== visible.length) return false
    return visible.every(({ seq, sources, replaced }) => {
      const cited = checkedSources(seq, sources)
      return seq < revision && cited !== undefined && new Set(replaced).size === replaced.length && replaced.every((prior) => cited.has(prior))
    })
  }, 'Inconsistent session snapshot')

export function initSnapshot(header: SessionHeader, inheritedEventCount: number): SessionSnapshot {
  return { key: sessionKeyFromHeader(header, inheritedEventCount), revision: 0, visible: [], replacements: 0, uncertain: false }
}

export function applyEvent(state: SessionSnapshot, event: SessionEvent): SessionSnapshot {
  if (state.uncertain || !isSurfaceEligibleType(event.type) || event.seq < state.revision) return state
  if (!isEventSeq(event.seq) || !Number.isSafeInteger(event.seq + 1)) return { ...state, uncertain: true }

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

/** Check a fully caught-up fold against the reopened session's live surface. Replay is required after a disagreement. */
export function reconcileSnapshot(state: SessionSnapshot, session: Pick<Session, 'header' | 'inheritedEventCount' | 'surface'>): SessionSnapshot {
  if (state.uncertain) return state

  const { nodes, replaceGeneration, contentGeneration } = session.surface
  if (
    sameSessionKey(state.key, sessionKeyFromHeader(session.header, session.inheritedEventCount)) &&
    replaceGeneration === state.replacements &&
    contentGeneration === replaceGeneration &&
    nodes.length === state.visible.length &&
    state.visible.every(({ seq }, index) => seq === nodes[index])
  ) {
    return state
  }
  return { ...state, uncertain: true }
}
