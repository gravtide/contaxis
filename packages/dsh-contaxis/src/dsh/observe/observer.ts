import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { FinishReason, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { reconcileSnapshot, reconcileVerifiedSnapshot } from '../../session/projection'
import type { SessionSnapshot } from '../../session/projection'
import type { AttemptKey, RequestKey } from '../../session/requests'
import type { SessionKey, SourceSpan } from '../../session/sources'
import { matchRequest, verifyText } from './presentation'
import type { TextCoverage, VisibleMessage } from './presentation'

type Outcome = 'returned' | 'failed' | 'cancelled' | 'unknown'

interface MatchedRequest {
  readonly session: SessionKey
  readonly messages: readonly VisibleMessage[]
}

interface Receipt {
  readonly key: AttemptKey
  readonly replySeq: number
}

interface Presentation extends Receipt {
  readonly original: readonly (Receipt & { readonly span: SourceSpan })[]
  readonly complete: boolean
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
  readonly release: AbortController
  readonly verified: WeakMap<Message, { seq: number; coverage: TextCoverage }>
  verification: Promise<void>
}

interface PresetLifetime {
  active: boolean
}

interface MainRequest {
  readonly matched?: MatchedRequest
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

export function createObserver(stateOf: (session: Session) => SessionSnapshot) {
  const steps = new WeakMap<Session, Step>()
  const observations = new WeakMap<Session, Observations>()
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

  function verifiedSnapshotOf(session: Session): SessionSnapshot | undefined {
    try {
      return reconcileVerifiedSnapshot(stateOf(session), session)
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
        release: new AbortController(),
        verified: new WeakMap(),
        verification: Promise.resolve(),
      }
      observations.set(session, activity)
    }
    return activity
  }

  function pair(session: Session, step: Step, attempt: Attempt, request: MainRequest): void {
    attempt.request = request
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
  }

  function recordOutcome(activity: Observations, attempt: Attempt, outcome: Outcome): void {
    activity[outcome]++
    activity.latest = { ...attempt.key, outcome }
  }

  function closeStep(session: Session, step: Step, aborted = false): void {
    const attempt = step.attempt
    if (attempt?.request) recordOutcome(activityOf(session), attempt, aborted || wasCancelled(step, attempt) ? 'cancelled' : 'unknown')
    steps.delete(session)
  }

  function settlePresentation(session: Session, step: Step, activity: Observations, receipt: Receipt, matched: MatchedRequest): void {
    const unverified: VisibleMessage[] = []
    for (const item of matched.messages) {
      const { node, message } = item
      if (!activity.presented.has(node.seq)) activity.presented.set(node.seq, { ...receipt, original: [], complete: false })
      if (activity.verified.get(message)?.seq !== node.seq) unverified.push(item)
    }
    if (unverified.length === 0) return
    // One bounded reader per session; neither the model stream nor a query waits for source verification.
    const stillAttached = () => active && step.preset.active && step.agent.session === session && !disposed.has(session)
    activity.verification = activity.verification.then(async () => {
      for (const item of unverified) {
        if (!stillAttached()) break
        const { node, message } = item
        let cached = activity.verified.get(message)
        try {
          if (cached?.seq !== node.seq) {
            const coverage = await verifyText(session, matched.session, item)
            if (coverage && stillAttached()) {
              cached = { seq: node.seq, coverage }
              activity.verified.set(message, cached)
            }
          }
        } catch {
          continue
        }
        if (!stillAttached() || cached?.seq !== node.seq) continue
        const previous = activity.presented.get(node.seq)
        if (!previous) continue
        const knownBlocks = new Set(previous.original.map(({ span }) => span.block))
        const added = cached.coverage.spans.filter((span) => !knownBlocks.has(span.block))
        activity.presented.set(node.seq, {
          ...previous,
          original: [...previous.original, ...added.map((span) => ({ ...receipt, span }))],
          complete: previous.complete || cached.coverage.complete,
        })
      }
    })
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
      if (!active || !step) return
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
      if (
        !step?.open ||
        step.agent !== agent ||
        request.sessionId !== session.id ||
        step.signal !== request.signal ||
        step.signal.aborted ||
        step.ambiguous ||
        step.requests.has(request)
      )
        return
      step.requests.add(request)
      const attempt = step.attempt
      if (attempt?.finish || attempt?.settlement) return
      if (attempt?.request || step.pending) {
        loseCorrelation(step)
        return
      }
      let matched: MatchedRequest | undefined
      try {
        const snapshot = stateOf(session)
        const messages = matchRequest(session, snapshot, request, true)
        if (messages) matched = { session: snapshot.key, messages }
      } catch {
        // A failed projection or surface read leaves the range unknown for this attempt.
      }
      if (attempt) pair(session, step, attempt, { matched })
      else step.pending = { matched }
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
        if (attempt.request.matched) settlePresentation(session, step, activity, { key: attempt.key, replySeq: frame.outcome.seq }, attempt.request.matched)
        else activity.unmapped++
      }
    },

    /** Wait only for the proof already queued by a matched model return. */
    async waitForPresentation(session: Session, signal: AbortSignal): Promise<boolean> {
      const activity = observations.get(session)
      if (!activity || !active) return false
      const generation = session.surface.contentGeneration
      const pending = activity.verification
      const cancelled = AbortSignal.any([signal, lifetime.signal, activity.release.signal])
      if (cancelled.aborted) return false
      let stop!: () => void
      const aborted = new Promise<boolean>((resolve) => {
        stop = () => resolve(false)
        cancelled.addEventListener('abort', stop, { once: true })
      })
      try {
        const verified = await Promise.race([
          pending.then(
            () => true,
            () => false
          ),
          aborted,
        ])
        return verified && !cancelled.aborted && observations.get(session) === activity && session.surface.contentGeneration === generation
      } finally {
        cancelled.removeEventListener('abort', stop)
      }
    },

    read(session: Session) {
      return readWith(session, snapshotOf(session))
    },

    /** Verified offloaded-image view for consumers that hold the validated projection proof. */
    readVerified(session: Session) {
      return readWith(session, verifiedSnapshotOf(session))
    },

    release(session: Session) {
      disposed.add(session)
      observations.get(session)?.release.abort()
      steps.delete(session)
      observations.delete(session)
    },

    dispose() {
      active = false
      lifetime.abort()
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
