import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { RequestKey } from '../../session/requests'
import type { ReadLookupIssue } from './automatic-read-locator'
import type { GuardedInput } from './request-input-guard'

const reasons: Record<ReadLookupIssue['reason'], string> = {
  ambiguous: 'More than one source path matches.',
  'no-source': 'No matching read was found in this session log.',
  failed: 'The first matching read failed.',
  incomplete: 'The first matching read was partial or truncated.',
  'outside-read': 'The requested lines are outside the first complete read.',
  unverified: 'The first matching read could not be verified.',
}

interface StagedIssue {
  readonly request: RequestKey
  readonly input: GuardedInput
  readonly authorized: () => boolean
  readonly reasons: readonly (ReadLookupIssue | { readonly reason: 'verification-uncertain' })[]
  entered?: true
}

function formatIssue(issue: StagedIssue['reasons'][number]): string {
  if (issue.reason === 'verification-uncertain') return 'The current verification basis needs confirmation.'
  const {
    target: { path, first, last },
    reason,
  } = issue
  const lines = first === last ? 'line ' + first : 'lines ' + first + '–' + last
  return 'First read of ' + JSON.stringify(path) + ', ' + lines + '. ' + reasons[reason]
}

/** Publish a lookup result only after the host accepts the exact ordinary message. */
export function createAutomaticReadIssues() {
  const pending = new WeakMap<Session, StagedIssue>()
  const published = new Map<Session, { readonly authorized: () => boolean; readonly text: string }>()

  function release(session: Session) {
    pending.delete(session)
    published.delete(session)
  }

  function observe(session: Session, event: SessionEvent, admitted: boolean) {
    switch (event.type) {
      case 'turn/start':
      case 'agent-preset/selected':
      case 'model/selection':
        release(session)
        break
      case 'step/start': {
        published.delete(session)
        const candidate = pending.get(session)
        if (candidate?.request.turn === event.data.turn && candidate.request.step === event.data.step) candidate.entered = true
        else pending.delete(session)
        break
      }
      case 'user/message': {
        if (event.surfaceOp !== 'append' || event.data.source.kind !== 'user') return
        published.delete(session)
        const candidate = pending.get(session)
        pending.delete(session)
        if (admitted && candidate?.entered && isDeepStrictEqual(event.data, candidate.input.message) && candidate.input.valid() && candidate.authorized()) {
          published.set(session, { authorized: candidate.authorized, text: candidate.reasons.slice(0, 3).map(formatIssue).join(' ') })
        }
        break
      }
      case 'step/end':
        pending.delete(session)
        break
      case 'turn/end':
        pending.delete(session)
        if (event.data.reason.kind !== 'completed' && event.data.reason.kind !== 'max-tokens') published.delete(session)
        break
    }
  }

  return {
    observe,
    release,
    stage(agent: Agent, candidate: StagedIssue) {
      if (candidate.reasons.length) pending.set(agent.session, candidate)
    },
    revalidate() {
      for (const [session, issue] of published) {
        if (!issue.authorized()) published.delete(session)
      }
    },
    read(agent: Agent) {
      const issue = published.get(agent.session)
      if (issue?.authorized()) return issue.text
    },
  }
}
