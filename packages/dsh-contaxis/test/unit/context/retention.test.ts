import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { readLineIntents } from '../../../src/context/retention'

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

it('distinguishes real narrow authority, quoted text, and uncertain ranges', () => {
  const english = 'Keep line 16 of the first read of record.txt verbatim for later comparison.'
  expect(readLineIntents(user(english))).toEqual([{ kind: 'retain', line: 16, path: 'record.txt', block: 0 }])
  expect(readLineIntents(user('请保留首次读取 record.txt 的第16行原文用于后续对照。'))).toMatchObject([{ kind: 'retain', line: 16, path: 'record.txt' }])
  expect(readLineIntents(user('Release the retention for line 16 of the first read of record.txt.'))).toMatchObject([{ kind: 'release' }])
  expect(readLineIntents(user('> ' + english))).toEqual([])
  expect(readLineIntents(user('Keep lines 16 or 17 of the first read of record.txt.'))).toEqual([{ kind: 'uncertain' }])
  expect(readLineIntents(user('Keep line 16 or 17 of the first read of record.txt.'))).toEqual([{ kind: 'uncertain' }])
})
