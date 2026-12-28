import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { FinishReason, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { readRecallEvent } from '../../recovery/recall'
import { reconcileSnapshot, reconcileStructuralSnapshot, projectionExplained } from '../../session/projection'
import type { SessionSnapshot, VisibleNode } from '../../session/projection'
import type { AttemptKey, RequestKey } from '../../session/requests'
import { sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey, type SessionKey, type SourceSpan } from '../../session/sources'
import { stillCurrent, verifySurface } from '../verified-ledger'
import type { OwnedAdvance, ProofReader, SurfaceProof } from '../verified-ledger'
import { coverageOf, matchRequest } from './presentation'
import type { TextCoverage, VisibleMessage } from './presentation'

type Outcome = 'returned' | 'failed' | 'cancelled' | 'unknown'

interface CapturedRequest {
  readonly session: Session
  readonly key: SessionKey
  readonly visible: readonly VisibleNode[]
  readonly messages: readonly VisibleMessage[]
  readonly replaceGeneration: number
  readonly contentGeneration: number
  readonly seq: number
  readonly turn: number
  readonly step: number
  readonly preset: PresetLifetime
  readonly origin: Step
}

interface MainRequest {
  readonly matched?: CapturedRequest
  readonly record?: PendingRecord
}

interface Receipt {
  readonly key: AttemptKey
  readonly replySeq: number
}

interface Presentation extends Receipt {
  readonly original: readonly (Receipt & { readonly span: SourceSpan })[]
  readonly complete: boolean
}

interface ProofItem {
  readonly item: VisibleMessage
  readonly coverage: TextCoverage
}

/** A matched node's text coverage, valid while its original, marks and derived message stay equal. */
interface CoverageRecord {
  readonly messageId: string
  readonly replaced: boolean
  readonly indexes: readonly number[]
  readonly derived: Message
  readonly coverage: TextCoverage
}

interface PendingRecord {
  readonly request: GenerateOptions
  readonly captured: CapturedRequest
  attempt?: AttemptKey
  receipt?: Receipt
  proof?: SurfaceProof
  coverage?: readonly ProofItem[]
  state: 'pending' | 'settled' | 'dropped'
}

interface Observations {
  requests: number
  attempts: number
  returned: number
  failed: number
  cancelled: number
  unknown: number
  unmapped: number
  latest?: AttemptKey & { readonly outcome: Outcome | 'running' }
  readonly presented: Map<number, Presentation>
  readonly pending: PendingRecord[]
  readonly attributed: Map<number, Attribution>
  readonly release: AbortController
  verification: Promise<void>
}

interface PresetLifetime {
  active: boolean
}

interface Attempt {
  readonly id: AssistantStreamFrame['attemptId']
  readonly key: AttemptKey
  request?: MainRequest
  finish?: FinishReason['kind']
  settlement?: SessionEvent<'assistant/message' | 'assistant/attempt'>
}

interface Step extends RequestKey {
  readonly agent: Agent
  readonly preset: PresetLifetime
  readonly signal: AbortSignal
  readonly requests: WeakSet<GenerateOptions>
  readonly seenStarts: Set<AssistantStreamFrame['attemptId']>
  open: boolean
  countedRequest: boolean
  streamRevision: number
  lastSettlementSeq: number
  pending?: MainRequest
  ambiguous: boolean
  attempt?: Attempt
}

/** Log events owned by one bound step, its attempt settlement, its turn end, or a command. */
type Attribution =
  | { readonly kind: 'step'; readonly step: Step }
  | { readonly kind: 'turn'; readonly step: Step }
  | { readonly kind: 'attempt'; readonly step: Step; readonly key: AttemptKey }
  | { readonly kind: 'command' }

function sameStep(left: RequestKey, right: RequestKey): boolean {
  return left.turn === right.turn && left.step === right.step
}

function wasCancelled(step: Step, attempt: Attempt): boolean {
  const event = attempt.settlement
  return step.signal.aborted || attempt.finish === 'aborted' || (event?.type === 'assistant/message' && event.data.interrupted === true)
}

function attemptOutcome(step: Step, attempt: Attempt, frame: Extract<AssistantStreamFrame, { type: 'end' }>): Outcome {
  if (wasCancelled(step, attempt)) return 'cancelled'
  if (step.ambiguous) return 'unknown'
  const event = attempt.settlement
  if (event && frame.outcome.kind === 'committed' && frame.outcome.seq === event.seq && frame.outcome.eventType === event.type) {
    if (event.type === 'assistant/attempt') return 'failed'
    // DSH defaults an omitted finish to stop and can commit a normal empty assistant message.
    if (attempt.finish !== 'error') return 'returned'
  }
  return 'unknown'
}

/** Owner of one event under the existing step/turn correlation; only the live step's items are owned here. */
function attributionOf(step: Step, event: SessionEvent): Attribution | undefined {
  switch (event.type) {
    case 'step/start':
    case 'step/end':
      return sameStep(step, event.data) ? { kind: 'step', step } : undefined
    case 'assistant/message':
    case 'assistant/attempt':
      return sameStep(step, event.data) && step.attempt ? { kind: 'attempt', step, key: step.attempt.key } : undefined
    case 'turn/end':
      return step.turn === event.data.turn ? { kind: 'turn', step } : undefined
    case 'tool/call':
    case 'tool/result':
      return event.data.turn === step.turn && event.data.step === step.step ? { kind: 'step', step } : undefined
    default:
      return undefined
  }
}

function observerAccess(session: Session, signal?: AbortSignal): ProofReader {
  return {
    allows: () => true,
    read: (seq) => {
      signal?.throwIfAborted()
      return readRecallEvent(session, seq)
    },
    async readRange(from, count) {
      signal?.throwIfAborted()
      if (count <= 0) return undefined
      try {
        const events = await session.readEvents(SessionLogOffset(from), SessionLogOffset(from + count))
        if (events.length === count && events.every((event, index) => event.seq === from + index)) return events
      } catch {
        // An unavailable log slice proves nothing.
      }
    },
  }
}

export function createObserver(stateOf: (session: Session) => SessionSnapshot) {
  const steps = new WeakMap<Session, Step>()
  const closedTurns = new WeakMap<Session, Step>()
  const coverages = new WeakMap<Session, Map<number, CoverageRecord>>()
  const observations = new WeakMap<Session, Observations>()
  const activities = new Set<Observations>()
  const disposed = new WeakSet<Session>()
  const lifetime = new AbortController()
  let active = true

  function currentStep(session: Session): Step | undefined {
    const step = steps.get(session)
    if (active && step?.preset.active) return step
  }

  function snapshotOf(session: Session): SessionSnapshot | undefined {
    try {
      return reconcileSnapshot(stateOf(session), session)
    } catch {
      return undefined
    }
  }

  function structuralSnapshotOf(session: Session): SessionSnapshot | undefined {
    try {
      return reconcileStructuralSnapshot(stateOf(session), session)
    } catch {
      return undefined
    }
  }

  function activityOf(session: Session): Observations {
    let activity = observations.get(session)
    if (!activity) {
      activity = {
        requests: 0,
        attempts: 0,
        returned: 0,
        failed: 0,
        cancelled: 0,
        unknown: 0,
        unmapped: 0,
        presented: new Map(),
        pending: [],
        attributed: new Map(),
        release: new AbortController(),
        verification: Promise.resolve(),
      }
      observations.set(session, activity)
      activities.add(activity)
    }
    return activity
  }

  function removePending(activity: Observations, record: PendingRecord): void {
    const index = activity.pending.indexOf(record)
    if (index >= 0) activity.pending.splice(index, 1)
    if (!activity.pending.length) activity.attributed.clear()
  }

  function drop(activity: Observations, record: PendingRecord): void {
    if (record.state !== 'pending') return
    record.state = 'dropped'
    removePending(activity, record)
  }

  function dropStepPending(activity: Observations, step: Step): void {
    for (const record of [...activity.pending]) {
      const { captured } = record
      if (captured.preset === step.preset && captured.turn === step.turn && captured.step === step.step) drop(activity, record)
    }
  }

  function derivedFor(session: Session, visible: readonly VisibleNode[]): Map<number, Message | null> | undefined {
    try {
      const messages = session.deriveMessages()
      const current = new Map<number, Message | null>()
      let index = 0
      for (const node of visible) current.set(node.seq, node.empty ? null : (messages[index++] ?? null))
      if (index > messages.length) return undefined
      return current
    } catch {
      return undefined
    }
  }

  function capturedIntact(session: Session, captured: CapturedRequest): boolean {
    if (captured.session !== session) return false
    if (!sameSessionKey(captured.key, sessionKeyFromHeader(session.header, session.inheritedEventCount))) return false
    const { nodes, replaceGeneration, contentGeneration } = session.surface
    if (replaceGeneration !== captured.replaceGeneration || contentGeneration !== captured.contentGeneration) return false
    if (nodes.length < captured.visible.length) return false
    for (let index = 0; index < captured.visible.length; index++) if (nodes[index] !== captured.visible[index].seq) return false
    const current = derivedFor(session, captured.visible)
    if (!current) return false
    return captured.messages.every(({ node, message }) => isDeepStrictEqual(current.get(node.seq), message))
  }

  function coverageCache(session: Session): Map<number, CoverageRecord> {
    let cache = coverages.get(session)
    if (!cache) {
      cache = new Map()
      coverages.set(session, cache)
    }
    return cache
  }

  function capturedFitsProof(captured: CapturedRequest, proof: SurfaceProof): boolean {
    if (captured.replaceGeneration !== proof.replaceGeneration || captured.contentGeneration !== proof.contentGeneration) return false
    const visible = proof.snapshot.visible
    if (visible.length < captured.visible.length) return false
    return captured.visible.every((node, index) => isDeepStrictEqual(visible[index], node))
  }

  function admits(owner: Attribution | undefined, record: PendingRecord): boolean {
    if (!owner) return false
    if (owner.kind === 'command') return true
    if (owner.step !== record.captured.origin) return false
    if (owner.kind === 'step' || owner.kind === 'turn') return true
    const key = record.receipt?.key ?? record.attempt
    return key !== undefined && owner.key.turn === key.turn && owner.key.step === key.step && owner.key.attempt === key.attempt
  }

  function recordAttribution(session: Session, event: SessionEvent, owner: Attribution): void {
    const activity = observations.get(session)
    if (!activity?.pending.some((record) => event.seq >= record.captured.seq)) return
    activity.attributed.set(event.seq, owner)
  }

  function suffixAttributed(session: Session, activity: Observations, record: PendingRecord, from: number): boolean {
    for (let seq = from; seq < session.seq; seq++) if (!admits(activity.attributed.get(seq), record)) return false
    return true
  }

  /** The exact attributed events a captured request's proof may span up to the current cursor. */
  function attributedAdvance(session: Session, activity: Observations, record: PendingRecord, proof: SurfaceProof): OwnedAdvance | undefined {
    const events: { seq: number; type: string }[] = []
    for (let seq = proof.through; seq < session.seq; seq++) {
      if (!admits(activity.attributed.get(seq), record)) return undefined
      const event = session.eventAt(SessionSeq(seq))
      if (!event || event.seq !== seq) return undefined
      events.push({ seq, type: String(event.type) })
    }
    return { from: proof.through, events }
  }

  function queueProof(session: Session, activity: Observations, record: PendingRecord): void {
    activity.verification = activity.verification.then(async () => {
      try {
        if (record.state !== 'pending') return
        const captured = record.captured
        if (!active || disposed.has(session) || activity.release.signal.aborted || !captured.preset.active) return drop(activity, record)
        if (!capturedIntact(session, captured)) return drop(activity, record)
        const signal = activity.release.signal
        const access = observerAccess(session, signal)
        const proof = await verifySurface(session, access, signal, true)
        if (!proof || record.state !== 'pending' || !active || disposed.has(session) || signal.aborted || !captured.preset.active) return drop(activity, record)
        if (!capturedIntact(session, captured)) return drop(activity, record)
        if (!capturedFitsProof(captured, proof)) return drop(activity, record)
        const cache = coverageCache(session)
        const coverage: ProofItem[] = []
        for (const item of captured.messages) {
          const indexes = proof.indexes(item.node.seq)
          const cached = cache.get(item.node.seq)
          if (
            cached &&
            cached.messageId === item.node.messageId &&
            cached.replaced === item.node.replaced.length > 0 &&
            isDeepStrictEqual(cached.indexes, indexes) &&
            isDeepStrictEqual(cached.derived, item.message)
          ) {
            coverage.push({ item, coverage: cached.coverage })
            continue
          }
          const event = await access.read(item.node.seq)
          if (!event || event.seq !== item.node.seq || record.state !== 'pending') return drop(activity, record)
          if (!projectionExplained(session, event, indexes)) return drop(activity, record)
          const text = coverageOf(session, captured.key, item, event)
          if (!text) return drop(activity, record)
          cache.set(item.node.seq, {
            messageId: item.node.messageId,
            replaced: item.node.replaced.length > 0,
            indexes: [...indexes],
            derived: structuredClone(item.message),
            coverage: text,
          })
          coverage.push({ item, coverage: text })
        }
        if (record.state !== 'pending' || !active || disposed.has(session) || signal.aborted || !captured.preset.active) return drop(activity, record)
        const advance = attributedAdvance(session, activity, record, proof)
        if (
          !advance ||
          !suffixAttributed(session, activity, record, captured.seq) ||
          !stillCurrent(proof, session, advance) ||
          !capturedIntact(session, captured)
        )
          return drop(activity, record)
        record.proof = proof
        record.coverage = coverage
        tryPublish(session, activity, record)
      } catch {
        drop(activity, record)
      }
    })
  }

  function tryPublish(session: Session, activity: Observations, record: PendingRecord): void {
    if (record.state !== 'pending' || !record.receipt || !record.proof || !record.coverage) return
    if (!active || disposed.has(session) || activity.release.signal.aborted || !record.captured.preset.active) return drop(activity, record)
    if (record.captured.session !== session || !capturedIntact(session, record.captured)) return drop(activity, record)
    if (!capturedFitsProof(record.captured, record.proof)) return drop(activity, record)
    const advance = attributedAdvance(session, activity, record, record.proof)
    if (!advance || !suffixAttributed(session, activity, record, record.captured.seq) || !stillCurrent(record.proof, session, advance))
      return drop(activity, record)
    const { key, replySeq } = record.receipt
    for (const { item, coverage } of record.coverage) {
      const previous = activity.presented.get(item.node.seq)
      const known = new Set((previous?.original ?? []).map(({ span }) => span.block))
      const added = coverage.spans.filter(({ block }) => !known.has(block))
      activity.presented.set(item.node.seq, {
        ...(previous ?? { key, replySeq }),
        original: [...(previous?.original ?? []), ...added.map((span) => ({ key, replySeq, span }))],
        complete: Boolean(previous?.complete) || coverage.complete,
      })
    }
    record.state = 'settled'
    removePending(activity, record)
  }

  function settlePresentation(session: Session, activity: Observations, record: PendingRecord, receipt: Receipt): void {
    if (record.state !== 'pending') return
    record.receipt = receipt
    tryPublish(session, activity, record)
  }

  function pair(session: Session, step: Step, attempt: Attempt, request: MainRequest): void {
    attempt.request = request
    if (request.record) request.record.attempt = attempt.key
    const activity = activityOf(session)
    if (!step.countedRequest) {
      step.countedRequest = true
      activity.requests++
    }
    activity.attempts++
    activity.latest = { ...attempt.key, outcome: 'running' }
  }

  function loseCorrelation(step: Step): void {
    step.pending = undefined
    // A later envelope has no attempt ID. Even after a new start it could belong to the closed attempt.
    step.ambiguous = true
    const activity = observations.get(step.agent.session)
    if (activity) dropStepPending(activity, step)
  }

  function recordOutcome(activity: Observations, attempt: Attempt, outcome: Outcome): void {
    activity[outcome]++
    activity.latest = { ...attempt.key, outcome }
  }

  function closeStep(session: Session, step: Step, aborted = false): void {
    const attempt = step.attempt
    if (attempt?.request) recordOutcome(activityOf(session), attempt, aborted || wasCancelled(step, attempt) ? 'cancelled' : 'unknown')
    if (aborted) {
      const activity = observations.get(session)
      if (activity) dropStepPending(activity, step)
    }
    closedTurns.set(session, step)
    steps.delete(session)
  }

  return {
    attachPreset() {
      const preset: PresetLifetime = { active: true }
      return {
        bind(agent: Agent, position: RequestKey, signal: AbortSignal) {
          const session = agent.session
          if (!active || !preset.active || disposed.has(session) || signal.aborted) return
          const existing = steps.get(session)
          if (existing && sameStep(existing, position)) return
          if (existing) closeStep(session, existing)
          steps.set(session, {
            turn: position.turn,
            step: position.step,
            agent,
            preset,
            signal,
            requests: new WeakSet(),
            seenStarts: new Set(),
            open: false,
            countedRequest: false,
            streamRevision: 0,
            lastSettlementSeq: -1,
            ambiguous: false,
          })
        },
        dispose() {
          preset.active = false
        },
      }
    },

    onEvent(session: Session, event: SessionEvent) {
      const step = steps.get(session)
      const activity = observations.get(session)
      if (!active) return
      if (activity?.pending.length) {
        // Command lifecycle events carry no surface effect and belong to their own transaction.
        if (event.type === 'command/run' || event.type === 'command/done') recordAttribution(session, event, { kind: 'command' })
        else if (step) {
          const owner = attributionOf(step, event)
          if (owner) recordAttribution(session, event, owner)
        } else if (event.type === 'turn/end') {
          // A turn ends right after its final step closed; only that closed step's turn is owned.
          const closed = closedTurns.get(session)
          if (closed && event.data.turn === closed.turn) recordAttribution(session, event, { kind: 'turn', step: closed })
        }
      }
      if (!step) {
        return
      }
      if (event.type === 'step/end' && sameStep(step, event.data)) {
        closeStep(session, step)
        return
      }
      if (event.type === 'turn/end' && step.turn === event.data.turn) {
        closeStep(session, step, event.data.reason.kind === 'aborted')
        return
      }
      if (!step.preset.active) return
      switch (event.type) {
        case 'step/start':
          if (sameStep(step, event.data)) step.open = true
          break
        case 'assistant/message':
        case 'assistant/attempt':
          if (sameStep(step, event.data) && event.seq > step.lastSettlementSeq) {
            step.lastSettlementSeq = event.seq
            const attempt = step.attempt
            if (!attempt?.request || attempt.settlement) loseCorrelation(step)
            if (attempt && !attempt.settlement) attempt.settlement = event
          }
          break
      }
    },

    onRequest(agent: Agent, request: GenerateOptions) {
      const session = agent.session
      const step = currentStep(session)
      if (!step || step.agent !== agent || request.sessionId !== session.id || step.signal !== request.signal || step.requests.has(request)) return
      // A new main request, matched or not, supersedes every earlier unpublished presentation.
      const pending = observations.get(session)
      if (pending) for (const record of [...pending.pending]) drop(pending, record)
      if (!step.open || step.signal.aborted || step.ambiguous) return
      step.requests.add(request)
      const attempt = step.attempt
      if (attempt?.finish || attempt?.settlement) return
      if (attempt?.request || step.pending) {
        loseCorrelation(step)
        return
      }
      let main: MainRequest = {}
      try {
        const snapshot = structuralSnapshotOf(session)
        if (snapshot && !snapshot.uncertain) {
          const messages = matchRequest(session, snapshot, request, true)
          if (messages) {
            const activity = activityOf(session)
            const record: PendingRecord = {
              request,
              captured: {
                session,
                key: snapshot.key,
                visible: snapshot.visible,
                messages,
                replaceGeneration: session.surface.replaceGeneration,
                contentGeneration: session.surface.contentGeneration,
                seq: session.seq,
                turn: step.turn,
                step: step.step,
                preset: step.preset,
                origin: step,
              },
              state: 'pending',
            }
            activity.pending.push(record)
            queueProof(session, activity, record)
            main = { matched: record.captured, record }
          }
        }
      } catch {
        // A failed projection or surface read leaves the range unknown for this attempt.
      }
      if (attempt) pair(session, step, attempt, main)
      else step.pending = main
    },

    onFrame(agent: Agent, frame: AssistantStreamFrame) {
      const session = agent.session
      const step = currentStep(session)
      if (!step?.open || step.agent !== agent || frame.revision <= step.streamRevision) return
      if (frame.type === 'start') {
        if (step.ambiguous || !sameStep(step, frame) || step.seenStarts.has(frame.attemptId)) return
        step.streamRevision = frame.revision
        step.seenStarts.add(frame.attemptId)
        if (step.attempt) {
          loseCorrelation(step)
          return
        }
        if (step.signal.aborted) {
          loseCorrelation(step)
          return
        }
        const key = { turn: step.turn, step: step.step, attempt: step.seenStarts.size }
        const pending = step.pending
        step.pending = undefined
        const attempt = { id: frame.attemptId, key }
        step.attempt = attempt
        if (pending) pair(session, step, attempt, pending)
        return
      }

      const attempt = step.attempt
      if (attempt?.id !== frame.attemptId) {
        if (!step.seenStarts.has(frame.attemptId) && (frame.type === 'end' || frame.chunk.type === 'finish')) {
          step.streamRevision = frame.revision
          loseCorrelation(step)
        }
        return
      }
      step.streamRevision = frame.revision
      if (frame.type === 'chunk') {
        if (frame.chunk.type === 'finish') {
          if (!attempt.request || (attempt.finish && attempt.finish !== frame.chunk.reason.kind)) loseCorrelation(step)
          attempt.finish = frame.chunk.reason.kind
        }
        return
      }
      step.attempt = undefined
      if (!attempt.request) {
        loseCorrelation(step)
        return
      }
      const activity = activityOf(session)
      const outcome = attemptOutcome(step, attempt, frame)
      recordOutcome(activity, attempt, outcome)
      if (outcome === 'unknown') loseCorrelation(step)
      if (outcome === 'returned' && frame.outcome.kind === 'committed') {
        const record = attempt.request.record
        if (attempt.request.matched && record) settlePresentation(session, activity, record, { key: attempt.key, replySeq: frame.outcome.seq })
        else activity.unmapped++
      } else if (attempt.request.record) {
        drop(activity, attempt.request.record)
      }
    },

    /** Wait only for the proof already queued by a matched model return. */
    async waitForPresentation(session: Session, signal: AbortSignal): Promise<boolean> {
      const activity = observations.get(session)
      if (!activity || !active) return false
      const generation = session.surface.contentGeneration
      const cancelled = AbortSignal.any([signal, lifetime.signal, activity.release.signal])
      if (cancelled.aborted) return false
      let stop!: () => void
      const aborted = new Promise<boolean>((resolve) => {
        stop = () => resolve(false)
        cancelled.addEventListener('abort', stop, { once: true })
      })
      const awaitingReceipt = () => activity.pending.some((record) => record.receipt !== undefined && record.state === 'pending')
      try {
        for (let round = 0; round < 4; round++) {
          const pending = activity.verification
          const verified = await Promise.race([
            pending.then(
              () => true,
              () => false
            ),
            aborted,
          ])
          if (!verified || cancelled.aborted) return false
          if (!awaitingReceipt() || activity.verification === pending) break
        }
        return !cancelled.aborted && observations.get(session) === activity && session.surface.contentGeneration === generation && !awaitingReceipt()
      } finally {
        cancelled.removeEventListener('abort', stop)
      }
    },

    /** Visible node seqs of matched presentations that are still internal (not yet published). */
    presenting(session: Session): readonly number[] {
      const activity = observations.get(session)
      if (!activity || !active) return []
      const seqs: number[] = []
      for (const record of activity.pending) {
        if (record.state !== 'pending') continue
        for (const { node } of record.captured.messages) seqs.push(node.seq)
      }
      return seqs
    },

    read(session: Session) {
      return readWith(session, snapshotOf(session))
    },

    /** Structural view for early rejection and request matching; not a complete proof. */
    readProjected(session: Session) {
      return readWith(session, structuralSnapshotOf(session))
    },

    /** Complete proof of the current surface, shared with the evidence gates. */
    verify(session: Session, signal?: AbortSignal): Promise<SurfaceProof | undefined> {
      if (!active || disposed.has(session)) return Promise.resolve(undefined)
      const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      if (combined.aborted) return Promise.resolve(undefined)
      const activity = observations.get(session)
      const scope = activity ? AbortSignal.any([combined, activity.release.signal]) : combined
      if (scope.aborted) return Promise.resolve(undefined)
      return verifySurface(session, observerAccess(session, scope), scope)
    },

    release(session: Session) {
      disposed.add(session)
      const activity = observations.get(session)
      if (activity) {
        for (const record of activity.pending) record.state = 'dropped'
        activity.pending.length = 0
        activity.attributed.clear()
        activity.release.abort()
        activities.delete(activity)
      }
      steps.delete(session)
      coverages.delete(session)
      observations.delete(session)
    },

    dispose() {
      active = false
      lifetime.abort()
      for (const activity of activities) {
        for (const record of activity.pending) record.state = 'dropped'
        activity.pending.length = 0
        activity.attributed.clear()
      }
    },
  }

  function readWith(session: Session, snapshot: SessionSnapshot | undefined) {
    const activity = observations.get(session)
    return {
      snapshot,
      requests: activity?.requests ?? 0,
      attempts: activity?.attempts ?? 0,
      returned: activity?.returned ?? 0,
      failed: activity?.failed ?? 0,
      cancelled: activity?.cancelled ?? 0,
      unknown: activity?.unknown ?? 0,
      unmapped: activity?.unmapped ?? 0,
      latest: activity?.latest,
      presented: new Map(activity?.presented) as ReadonlyMap<number, Presentation>,
    }
  }
}

export type ContaxisObserver = ReturnType<typeof createObserver>

declare module '@deepseek-ai/cordis' {
  interface Context {
    contaxisHost: ContaxisObserver
  }
}
