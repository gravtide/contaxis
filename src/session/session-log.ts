import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionKey } from './sources'

export function sessionKeyFromHeader(header: SessionHeader, inheritedEventCount: number): SessionKey {
  const { id, createdAt, version, cwd, isSeeded } = header
  return { id, createdAt, version, ...(cwd === undefined ? {} : { cwd }), isSeeded, inheritedEventCount }
}

export function getLoggedMessage(event: SessionEvent) {
  switch (event.type) {
    case 'user/message':
      return event.data
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result':
      return event.data.message
  }
}
