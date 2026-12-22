import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { readToolReplacement } from '../../../src/dsh/local/tool-replacement'
import { readSessionSourceSpan } from '../../../src/session/session-log'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import {
  controlledReadPreset,
  nativeReadPreset,
  readFileThroughAgent,
  readFixtureLines,
  registerReadPresets,
  withReadFixture,
} from '../../support/read-fixture'

const fileName = 'evidence.txt'
const middle = 'unique 🧭 middle'

async function originals(agent: Agent, count = 2) {
  const events = await agent.session.readEvents()
  const results = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp === 'append')
  expect(results).toHaveLength(count)
  return results
}

function originalRange(seq: number, message: Message) {
  const [block] = message.content
  assert.ok(block?.type === 'text')
  const offset = block.text.indexOf(middle)
  assert.ok(offset >= 0)
  const start = Array.from(block.text.slice(0, offset)).length
  const end = start + Array.from(middle).length
  return { span: { seq, block: 0, start, end }, command: '/contaxis recall #' + seq + ' 0 [' + start + ',' + end + ')' }
}

function occurrences(messages: readonly RequestMessage[]) {
  return messages.reduce((count, message) => {
    for (const block of message.content) {
      if (block.type === 'text') count += block.text.split(middle).length - 1
    }
    return count
  }, 0)
}

it('saves tokens on a redundant native read and restores an old code-point range after reopen', async () => {
  await withReadFixture(async ({ ctx, workspace, create, resume, model }) => {
    await registerReadPresets(ctx, { localManagement: true })
    const filePath = join(workspace, fileName)
    await writeFile(filePath, readFixtureLines.join('\r\n') + '\r\n')
    const native = await create('native', nativeReadPreset)
    const managed = await create('managed', controlledReadPreset)

    for (const { agent } of [native, managed]) {
      const sessionRequests = () => model.requests.filter(({ sessionId }) => sessionId === agent.session.id)
      await readFileThroughAgent(model, agent, { file_path: fileName })
      const [first] = await originals(agent, 1)
      expect(sessionRequests()[1].messages).toContainEqual(first.data.message)
      await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)

      await readFileThroughAgent(model, agent, { file_path: fileName })
      const [, second] = await originals(agent)
      expect(sessionRequests()).toHaveLength(4)
      expect(sessionRequests()[3].messages).toContainEqual(second.data.message)
      await expect.poll(() => read(ctx, agent.session).presented.get(second.seq)?.complete).toBe(true)
      expect(second.data.message.content).toEqual(first.data.message.content)
    }

    const { agent } = managed
    const { session } = agent
    const [first, second] = await originals(agent)
    const { span, command } = originalRange(first.seq, first.data.message)
    const nextPrompt = 'Continue without reading again'
    await send(native.agent, nextPrompt)
    await send(agent, nextPrompt)
    expect(model.requests).toHaveLength(10)
    const [nativeRequest, managedRequest] = model.requests.slice(-2)
    expect(nativeRequest.sessionId).toBe(native.agent.session.id)
    expect(managedRequest.sessionId).toBe(session.id)
    const snapshot = read(ctx, session).snapshot
    const events = await session.readEvents()
    const prices = events.filter((event) => event.type === 'compaction/prune')
    expect(prices.map(({ data }) => data.shadowedSeqs)).toEqual([[first.seq]])
    expect(prices[0].data.shadowedTokenCount).toBe(ctx.tokenMeter.estimateMessage(first.data.message))
    const replacement = events.find((event) => event.type === 'tool/result' && event.seq === prices[0].seq + 1)
    assert.ok(replacement?.type === 'tool/result')
    expect(await readToolReplacement(session, replacement)).toMatchObject({ originalSeq: first.seq, representativeSeq: second.seq, retained: [] })
    expect(replacement.data.message.toolCallId).toBe(first.data.message.toolCallId)
    expect(replacement.data.meta).toEqual(first.data.meta)
    expect(session.surface.nodes).not.toContain(first.seq)
    expect(session.surface.nodes).toContain(second.seq)
    expect(managedRequest.messages).toContainEqual(replacement.data.message)
    expect(managedRequest.messages).toContainEqual(second.data.message)
    expect(managedRequest.messages).not.toContainEqual(first.data.message)
    const estimateToolResults = (messages: readonly RequestMessage[]) =>
      messages.filter((message) => message.role === 'tool').reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), 0)
    expect(estimateToolResults(managedRequest.messages)).toBeLessThan(estimateToolResults(nativeRequest.messages))
    expect(ctx.tokenMeter.measure(session).surfaceTokens).toBeLessThan(ctx.tokenMeter.measure(native.agent.session).surfaceTokens)

    await ctx.sessions.flush(session)
    await managed.dispose()
    await writeFile(filePath, 'Changed file contents\r\n')
    const { agent: reopened } = await resume(session.id, controlledReadPreset)
    const reopenedSnapshot = read(ctx, reopened.session).snapshot
    expect(reopenedSnapshot.visible).toEqual(snapshot.visible)
    await expect(readSessionSourceSpan(reopened.session, { session: reopenedSnapshot.key, span })).resolves.toBe(middle)
    expect(ctx.commands.list(reopened)).toContainEqual(
      expect.objectContaining({
        name: 'contaxis',
        input: { hint: 'status | inspect | recall #event block [start,end)' },
      })
    )
    expect(ctx.commands.list(native.agent)).toContainEqual(expect.objectContaining({ name: 'contaxis', input: { hint: 'status | inspect' } }))
    const inspection = await ctx.commands.execute(reopened, '/contaxis inspect', [], new AbortController().signal)
    expect(inspection?.result.kind).toBe('success')
    expect(inspection?.result.text).toContain('Replacement #' + replacement.seq + ' from original #' + first.seq)
    const originalBlock = first.data.message.content[0]
    assert.ok(originalBlock.type === 'text')
    expect(inspection?.result.text).toContain('#' + first.seq + ' block 0 [0,' + Array.from(originalBlock.text).length + ')')
    expect(inspection?.result.text).not.toContain(middle)
    const modelCalls = model.requests.length
    const before = occurrences(reopened.session.deriveMessages())
    const recall = () => ctx.commands.execute(reopened, command, [], new AbortController().signal)
    expect((await recall())?.result.kind).toBe('success')
    expect(model.requests).toHaveLength(modelCalls)
    await send(reopened, 'Continue with the recalled range')
    expect(model.requests).toHaveLength(modelCalls + 1)
    const firstDelivery = model.requests.at(-1)
    assert.ok(firstDelivery)
    expect(occurrences(firstDelivery.messages)).toBe(before + 1)
    const recalledEvents = await reopened.session.readEvents()
    const recalledPrices = recalledEvents.filter((event) => event.type === 'compaction/prune')
    expect(recalledPrices.map(({ data }) => data.shadowedSeqs)).toEqual([[first.seq], [replacement.seq]])
    const restored = recalledEvents.find((event) => event.seq === recalledPrices[1].seq + 1)
    assert.ok(restored?.type === 'tool/result')
    expect(await readToolReplacement(reopened.session, restored)).toMatchObject({ originalSeq: first.seq, retained: [span] })
    expect(restored.data.meta).toEqual(first.data.meta)
    expect(firstDelivery.messages).toContainEqual(restored.data.message)

    expect((await recall())?.result.kind).toBe('success')
    expect(model.requests).toHaveLength(modelCalls + 1)
    await send(reopened, 'Continue with the same range')
    expect(model.requests).toHaveLength(modelCalls + 2)
    const repeatDelivery = model.requests.at(-1)
    assert.ok(repeatDelivery)
    expect(occurrences(repeatDelivery.messages)).toBe(before + 1)
    expect((await reopened.session.readEvents()).filter((event) => event.type === 'compaction/prune')).toEqual(recalledPrices)
    expect(reopened.session.surface.nodes).toContain(restored.seq)
  })
})

it('keeps a requested still-visible original available in the next managed step', async () => {
  await withReadFixture(async ({ ctx, workspace, create, model }) => {
    await registerReadPresets(ctx, { localManagement: true })
    await writeFile(join(workspace, fileName), readFixtureLines.join('\r\n') + '\r\n')
    const { agent } = await create('managed-protected', controlledReadPreset)
    await readFileThroughAgent(model, agent, { file_path: fileName })
    const [first] = await originals(agent, 1)
    await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
    const { command } = originalRange(first.seq, first.data.message)
    expect((await ctx.commands.execute(agent, command, [], new AbortController().signal))?.result.kind).toBe('success')
    expect(model.requests).toHaveLength(2)
    await readFileThroughAgent(model, agent, { file_path: fileName }, 'Read again and compare the requested original')
    const [, second] = await originals(agent)
    expect(model.requests).toHaveLength(4)
    expect(model.requests[3].messages).toContainEqual(first.data.message)
    expect(model.requests[3].messages).toContainEqual(second.data.message)
    expect(agent.session.surface.nodes).toContain(first.seq)

    await send(agent, 'Continue without comparing')
    expect(model.requests).toHaveLength(5)
    const events = await agent.session.readEvents()
    const prices = events.filter((event) => event.type === 'compaction/prune')
    expect(prices.map(({ data }) => data.shadowedSeqs)).toEqual([[first.seq]])
  })
})
