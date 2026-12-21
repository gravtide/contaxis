import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { extractEvidence } from '../../src/dsh/evidence'
import { replaceToolResult } from '../../src/dsh/tool-replacement'
import { requiredToolSpans } from '../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { send } from '../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../support/read-fixture'

async function readTurn(agent: Agent) {
  const events = await agent.session.readEvents()
  const user = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'user')
  const request = events.find((event) => event.type === 'assistant/message' && event.data.message.content.some(({ type }) => type === 'tool-call'))
  const result = events.find((event) => event.type === 'tool/result')
  assert.ok(user && request && result)
  const index = agent.session.surface.nodes.indexOf(user.seq)
  return { user, request, result, index }
}

it('extracts only original model-facing blocks from an ordered retiring range with a real read and M2 replacement', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, workspace, model }) => {
    const path = join(workspace, 'evidence.log')
    await writeFile(path, readFixtureLines.join('\r\n') + '\r\n')
    const handle = await create('m3-read-extraction', capacityPresets.local)
    const { agent } = handle
    const { session } = agent
    const instruction = 'Check the diagnostic record. Keep the original punctuation.'
    await readFileThroughAgent(model, agent, { file_path: path }, instruction)
    const { user, request, result, index } = await readTurn(agent)
    const block = result.data.message.content[0]
    assert.ok(block?.type === 'text')
    expect(block.text).toContain('unique 🧭 middle')
    const throughResult = () => {
      const nodes = session.surface.nodes
      return nodes.slice(index, index + 3)
    }
    expect(throughResult()).toEqual([user.seq, request.seq, result.seq])
    await expect(extractEvidence(session, [user.seq, request.seq])).resolves.toBeUndefined()
    await expect(extractEvidence(session, [result.seq])).resolves.toBeUndefined()
    await expect(extractEvidence(session, [result.seq, request.seq])).resolves.toBeUndefined()
    await expect(extractEvidence(session, [user.seq, result.seq])).resolves.toBeUndefined()
    const source = [
      { seq: user.seq, block: 0, role: 'user', text: instruction, turn: 1 },
      { seq: result.seq, block: 0, role: 'tool', text: block.text, turn: 1, toolName: 'read', isError: false },
    ]
    const expected = await extractEvidence(session, throughResult())
    expect(expected).toEqual(source)
    assert.ok(expected)
    const required = { seq: result.seq, block: 0, start: 3, end: 15 }
    expect(requiredToolSpans(expected, [{ ...required, seq: user.seq }, required])).toEqual([required])

    let replaced = false
    const end = ctx.on('agent/pre-step', ({ agent: owner, turn, step }, next) => {
      if (owner === agent && turn === 2 && step === 1) {
        replaced =
          replaceToolResult(session, ctx.tokenMeter, {
            current: result,
            content: [{ type: 'text', text: 'Reference to previously presented evidence' }],
            expectedGeneration: session.surface.contentGeneration,
            originalSeq: result.seq,
            retained: [],
          }) !== undefined
      }
      return next()
    })
    await send(agent, 'Keep working from the record')
    end()
    expect(replaced).toBe(true)
    const range = throughResult()
    expect(range[2]).not.toBe(result.seq)
    const calls = model.requests.length
    await expect(extractEvidence(session, range)).resolves.toEqual(source)
    expect(model.requests).toHaveLength(calls)
    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id, capacityPresets.local)
    await writeFile(path, 'File changed after the original read')
    await expect(extractEvidence(reopened.agent.session, range)).resolves.toEqual(source)
    const reads = vi.spyOn(reopened.agent.session, 'readEvents')
    await expect(extractEvidence(reopened.agent.session, range, AbortSignal.abort())).resolves.toBeUndefined()
    expect(reads).not.toHaveBeenCalled()
  })
})
