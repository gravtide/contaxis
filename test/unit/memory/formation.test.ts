import { expect, it } from 'vitest'
import { formDecisionMemory, formMemory } from '../../../src/memory/formation'
import type { DecisionSource } from '../../../src/session/decisions'
import type { SessionKey } from '../../../src/session/sources'

const session: SessionKey = { id: 's', version: 4, createdAt: 1, inheritedEventCount: 0, isSeeded: false }

it('keeps distinct confirmed questions sharing one source and records limits, structured blockers and failure evidence', () => {
  const tool = { seq: 11, block: 0, turn: 1, role: 'tool', text: 'actual answer', isError: false } as const
  const choice = { state: 'answered', selected: ['A'] } as const
  const questions: DecisionSource = {
    ...tool,
    question: {
      form: 'immediate',
      callSeq: 10,
      callId: 'choice',
      resultSeq: 11,
      arguments: '{}',
      questions: [
        { id: 'layout', question: 'Layout?', answer: choice },
        { id: 'platform', question: 'Platform?', answer: choice },
        { id: 'note', question: 'Notes?', answer: { state: 'skipped' } },
      ],
    },
  }
  const [entry] = formDecisionMemory(session, [questions], true)
  expect(entry.reasons.map(({ subject }) => subject)).toEqual(['[10,"layout"]', '[10,"platform"]'])
  expect(formMemory(session, { ...tool, role: 'user', text: 'Only for this trial, keep the red sample.' })[0].reasons[0].kind).toBe('limitation')
  expect(formMemory(session, { ...tool, toolName: 'verify', text: 'job=frontdesk; status=pending' })[0].reasons[0].kind).toBe('unresolved')
  const log = '<path>/fixture/run.txt</path>\n<type>file</type>\n<content>\n1: result FAIL\n2: status idle\n\n(End of file - total 2 lines)\n</content>'
  const [failed] = formMemory(session, { ...tool, toolName: 'read', text: log })
  expect(failed.reasons[0].kind).toBe('counterevidence')
  expect(Array.from(log).slice(failed.source.span.start, failed.source.span.end).join('')).toBe('1: result FAIL')
})
