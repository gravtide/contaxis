import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type EpochHeader, type Session } from '@deepseek-ai/dsh-session'
import type { RequestKey } from '../../session/requests'

type RequestError = Parameters<Events['agent/request-error']>[0]

export interface OverflowAttempt extends RequestKey {
  readonly agent: Agent
  readonly session: Session
  readonly header: EpochHeader
  readonly signal: AbortSignal
  readonly attemptSeq: number
}

async function observedOverflow(input: RequestError): Promise<OverflowAttempt | undefined> {
  const { agent, provider, turn, step, signal } = input
  const { session } = agent
  const header = session.requestHeader()
  const route = session.requestContext()
  const attemptSeq = session.seq - 1
  if (!header || !route || attemptSeq < 0 || provider !== header.config.provider || provider !== route.provider || route.model !== header.config.model)
    return undefined
  const rows = await session.readEvents(SessionLogOffset(attemptSeq), SessionLogOffset(attemptSeq + 1))
  const [event] = rows
  if (
    signal.aborted ||
    agent.session !== session ||
    session.seq !== attemptSeq + 1 ||
    rows.length !== 1 ||
    event.seq !== attemptSeq ||
    event.type !== 'assistant/attempt' ||
    event.data.turn !== turn ||
    event.data.step !== step
  )
    return undefined
  const last = event.data.stream.at(-1)
  if (
    last?.type !== 'chunk' ||
    last.chunk.type !== 'finish' ||
    last.chunk.reason.kind !== 'error' ||
    last.chunk.reason.failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE
  )
    return undefined
  return { agent, session, header, signal, turn, step, attemptSeq }
}

/** One recovery evaluation per live logical request. Unhandled failures continue down DSH's waterfall. */
export function installOverflowRecovery(ctx: Context, owns: (agent: Agent) => boolean, recover: (attempt: OverflowAttempt) => Promise<boolean>): void {
  const seen = new WeakMap<Session, RequestKey>()
  ctx.on(
    'agent/request-error',
    async (input, next) => {
      const { agent, turn, step, signal, failure } = input
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted || !owns(agent)) return next()
      const { session } = agent
      const prior = seen.get(session)
      if (prior && (prior.turn > turn || (prior.turn === turn && prior.step >= step))) return next()
      seen.set(session, { turn, step })
      try {
        const attempt = await observedOverflow(input)
        if (attempt && owns(agent) && (await recover(attempt)) && !signal.aborted && owns(agent) && agent.session === session) return { kind: 'retry' }
      } catch {
        // Recovery cannot replace the failure reported by the adapter.
      }
      if (signal.aborted) return undefined
      return next()
    },
    { prepend: true }
  )
}
