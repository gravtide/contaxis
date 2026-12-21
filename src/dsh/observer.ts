import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { FinishReason, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { reconcileSnapshot } from '../session/projection'
import type { SessionSnapshot } from '../session/projection'
import type { AttemptKey, RequestKey } from '../session/requests'
import type { SessionKey, SourceSpan } from '../session/sources'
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
  readonly verified: WeakMap<Message, { seq: number; coverage: TextCoverage }>
  verification: Promise<void>
}

interface PresetLifetime {
  active: boolean
}

interface Attempt {
  readonly id: AssistantStreamFrame['attemptId']
  readonly key: AttemptKey
  readonly matched?: MatchedRequest
  finish?: FinishReason['kind']
  settlement?: SessionEvent<'assistant/message' | 'assistant/attempt'>
}

interface Step extends RequestKey {
  readonly agent: Agent
  readonly preset: PresetLifetime
  readonly signal: AbortSignal
  readonly requests: WeakSet<GenerateOptions>
  open: boolean
  attempts: number
  streamRevision: number
  pending?: { readonly matched?: MatchedRequest }
  attempt?: Attempt
}

function sameStep(left: RequestKey, right: RequestKey): boolean {
  return left.turn === right.turn && left.step === right.step
}

function attemptOutcome(step: Step, attempt: Attempt, frame: Extract<AssistantStreamFrame, { type: 'end' }>): Outcome {
  const event = attempt.settlement
  const aborted = step.signal.aborted || attempt.finish === 'aborted'
  if (event && frame.outcome.kind === 'committed' && frame.outcome.seq === event.seq && frame.outcome.eventType === event.type) {
    if (event.type === 'assistant/attempt') return aborted ? 'cancelled' : 'failed'
    if (event.data.interrupted) return 'cancelled'
    if (event.data.message.content.length > 0 && (attempt.finish === 'stop' || attempt.finish === 'tool-calls' || attempt.finish === 'max-tokens')) {
      return 'returned'
    }
  }
  return aborted ? 'cancelled' : 'unknown'
}

export function createObserver(stateOf: (session: Session) => SessionSnapshot) {
  const steps = new WeakMap<Session, Step>()
  const observations = new WeakMap<Session, Observations>()
  const disposed = new WeakSet<Session>()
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
        verified: new WeakMap(),
        verification: Promise.resolve(),
      }
      observations.set(session, activity)
    }
    return activity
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
          const existing = currentStep(session)
          if (existing && sameStep(existing, position)) return
          steps.set(session, {
            turn: position.turn,
            step: position.step,
            agent,
            preset,
            signal,
            requests: new WeakSet(),
            open: false,
            attempts: 0,
            streamRevision: 0,
          })
        },
        dispose() {
          preset.active = false
        },
      }
    },

    onEvent(session: Session, event: SessionEvent) {
      const step = currentStep(session)
      if (!step) return
      switch (event.type) {
        case 'step/start':
          if (sameStep(step, event.data)) step.open = true
          break
        case 'assistant/message':
        case 'assistant/attempt':
          if (step.attempt && sameStep(step, event.data)) step.attempt.settlement = event
          break
        case 'step/end':
          if (sameStep(step, event.data)) steps.delete(session)
          break
        case 'turn/end':
          if (step.turn === event.data.turn) steps.delete(session)
          break
      }
    },

    onRequest(agent: Agent, request: GenerateOptions) {
      const session = agent.session
      const step = currentStep(session)
      if (!step?.open || step.agent !== agent || step.signal !== request.signal || step.signal.aborted || step.attempt || step.requests.has(request)) return
      step.requests.add(request)
      if (step.pending) {
        step.pending = {}
        return
      }
      let matched: MatchedRequest | undefined
      try {
        const snapshot = stateOf(session)
        const messages = matchRequest(session, snapshot, request)
        if (messages) matched = { session: snapshot.key, messages }
      } catch {
        // A failed projection or surface read leaves the range unknown for this attempt.
      }
      step.pending = { matched }
    },

    onFrame(agent: Agent, frame: AssistantStreamFrame) {
      const session = agent.session
      const step = currentStep(session)
      if (!step?.open || step.agent !== agent || frame.revision <= step.streamRevision) return
      if (frame.type === 'start') {
        if (!step.pending || step.attempt || !sameStep(step, frame)) return
        step.streamRevision = frame.revision
        const key = { turn: step.turn, step: step.step, attempt: ++step.attempts }
        step.attempt = { id: frame.attemptId, key, matched: step.pending.matched }
        step.pending = undefined
        const activity = activityOf(session)
        if (key.attempt === 1) activity.requests++
        activity.attempts++
        activity.latest = { ...key, outcome: 'running' }
        return
      }

      const attempt = step.attempt
      if (!attempt || attempt.id !== frame.attemptId) return
      step.streamRevision = frame.revision
      if (frame.type === 'chunk') {
        if (frame.chunk.type === 'finish') attempt.finish = frame.chunk.reason.kind
        return
      }
      step.attempt = undefined
      const activity = activityOf(session)
      const outcome = attemptOutcome(step, attempt, frame)
      activity[outcome]++
      activity.latest = { ...attempt.key, outcome }
      if (outcome === 'returned' && frame.outcome.kind === 'committed') {
        if (attempt.matched) settlePresentation(session, step, activity, { key: attempt.key, replySeq: frame.outcome.seq }, attempt.matched)
        else activity.unmapped++
      }
    },

    read(session: Session) {
      const activity = observations.get(session)
      return {
        snapshot: snapshotOf(session),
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
    },

    release(session: Session) {
      disposed.add(session)
      steps.delete(session)
      observations.delete(session)
    },

    dispose() {
      active = false
    },
  }
}

export type ContaxisObserver = ReturnType<typeof createObserver>

declare module '@deepseek-ai/cordis' {
  interface Context {
    contaxisHost: ContaxisObserver
  }
}
