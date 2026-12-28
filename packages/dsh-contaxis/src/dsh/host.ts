import type { Context } from '@deepseek-ai/cordis'
import type { SessionSnapshot } from '../session/projection'

export const name = 'contaxis'

export function apply(ctx: Context): void {
  ctx.logger.debug('Contaxis loaded')
  ctx.effect(() => () => ctx.logger.debug('Contaxis unloaded'))
  ctx.inject(['agents', 'llm', 'sessionProjections'], async (child) => {
    const [{ isAgentLoopRequest }, { applyEvent, initSnapshot, sessionSnapshotSchemaVersion, snapshotSchema }, { createObserver }, { createQuestionService }] =
      await Promise.all([import('@deepseek-ai/dsh-llm'), import('../session/projection'), import('./observe/observer'), import('./questions/question-service')])
    const projection = await child.sessionProjections.register<'contaxis/session', SessionSnapshot>({
      key: 'contaxis/session',
      stateVersion: sessionSnapshotSchemaVersion,
      stateSchema: snapshotSchema,
      init: initSnapshot,
      apply: applyEvent,
    })
    const observer = createObserver((session) => projection.stateOf(session))
    child.effect(() => observer.dispose)
    child.on('session/event', observer.onEvent)
    child.on('agent/assistant-stream', ({ agent, frame }) => observer.onFrame(agent, frame))
    child.on('agent/disposed', ({ agent }) => observer.release(agent.session))
    child.on('session/disposed', observer.release)
    child.on('llm/stream', (request, next) => {
      try {
        if (request.sessionId && isAgentLoopRequest(request)) {
          const agent = child.agents.get(request.sessionId)
          if (agent) observer.onRequest(agent, request)
        }
      } catch {
        // Observation is optional for every model call.
      }
      return next()
    })
    child.provide('contaxisHost', observer)
    child.provide('contaxisQuestions', createQuestionService(child))
  })
}
