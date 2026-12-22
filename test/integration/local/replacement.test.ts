import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readToolReplacement, replaceToolResult } from '../../../src/dsh/local/tool-replacement'
import { readSessionSourceSpan, sessionKeyFromHeader } from '../../../src/session/session-log'
import { loadContaxis, managedDefinition, read } from '../../support/contaxis-fixture'
import { FixtureCompaction, send } from '../../support/dsh-fixture'
import {
  controlledReadPreset,
  readFileThroughAgent,
  readFixtureLines,
  registerReadPresets,
  withReadFixture,
  type ReadFixture,
} from '../../support/read-fixture'

const preset = 'fixture-replacement'
type Result = SessionEvent<'tool/result'>

async function prepareReads({ ctx, workspace, create, model }: ReadFixture, id: string) {
  await loadContaxis(ctx)
  ctx.loader.builtins['fixture-replacement-compaction'] = FixtureCompaction
  await ctx.agentPresets.register({
    id: preset,
    plugins: [
      { id: 'compaction', name: 'cordis:fixture-replacement-compaction', isolate: { compaction: true }, config: { auto: false } },
      ...managedDefinition.plugins,
    ],
  })
  const path = join(workspace, 'record.txt')
  await writeFile(path, readFixtureLines.join('\r\n') + '\r\n')
  const handle = await create(id, preset)
  const { agent } = handle
  const args = { file_path: 'record.txt' }
  await readFileThroughAgent(model, agent, args)
  await readFileThroughAgent(model, agent, args)
  expect(model.requests).toHaveLength(4)
  const results = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
  expect(results).toHaveLength(2)
  const [original, representative] = results
  expect(original.data.message.isError).toBe(false)
  expect(original.data.message.content).toEqual(representative.data.message.content)
  expect(original.data.message.toolCallId).not.toBe(representative.data.message.toolCallId)
  await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
  return { handle, original, representative, path }
}

function originalText(result: Result): string {
  const [block] = result.data.message.content
  assert.ok(result.data.message.content.length === 1 && block.type === 'text')
  return block.text
}

function originalReference(session: Session, result: Result) {
  const text = originalText(result)
  const marker = 'unique 🧭 middle'
  const offset = text.indexOf(marker)
  assert.ok(offset >= 0)
  const start = Array.from(text.slice(0, offset)).length
  return {
    session: sessionKeyFromHeader(session.header, session.inheritedEventCount),
    span: { seq: result.seq, block: 0, start, end: start + Array.from(marker).length },
  }
}

function meterState(ctx: Context, session: Session) {
  const measure = ctx.tokenMeter.measure(session)
  const projection = ctx.sessionProjections.getProjections(session, ['contextBreakdown'])
  const breakdown = projection.values.contextBreakdown
  assert.ok(breakdown)
  expect(projection.meta.contextBreakdown.error).toBe(false)
  expect(projection.asOfSeq).toBe(session.seq - 1)
  expect(measure.logRevision).toBe(session.seq)
  expect(measure.nodes.map(({ seq }) => seq)).toEqual(session.surface.nodes)
  const freshPrice = session.deriveMessages().reduce((total, message) => total + ctx.tokenMeter.estimateMessage(message), 0)
  expect(measure.surfaceTokens).toBe(freshPrice)
  expect(breakdown.systemTokens + breakdown.messageTokens).toBe(freshPrice)
  expect(measure.totalTokens).toBe(freshPrice + breakdown.toolsTokens)
  return { measure, breakdown }
}

function price(ctx: Context, result: Result) {
  return {
    shadowedRange: { start: result.seq, end: result.seq },
    shadowedSeqs: [result.seq],
    shadowedTokenCount: ctx.tokenMeter.estimateMessage(result.data.message),
  }
}

function candidate(session: Session, original: Result, representative: Result) {
  return {
    current: original,
    originalSeq: original.seq,
    representativeSeq: representative.seq,
    retained: [],
    expectedGeneration: session.surface.contentGeneration,
    content: [{ type: 'text' as const, text: 'See identical read result #' + representative.seq + '.' }],
  }
}

async function duringNextStep(ctx: Context, agent: Agent, operation: () => void) {
  let called = false
  let operationError: unknown
  const remove = ctx.on('agent/pre-step', async (input, next) => {
    const decision = await next()
    if (input.agent === agent && decision.kind === 'enter' && !called) {
      called = true
      try {
        operation()
      } catch (error) {
        operationError = error
        throw error
      }
    }
    return decision
  })
  try {
    await send(agent, 'Continue with the two recorded reads')
  } finally {
    remove()
  }
  expect(called).toBe(true)
  if (operationError !== undefined) throw operationError
  const events = await agent.session.readEvents()
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
}

async function readStored(ctx: Context, session: Session) {
  await using handle = await ctx.sessionPersistence.open(session.id, 'read')
  return (await handle.read()).events
}

it('rejects a bad replacement batch without committing a lone shadow price', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, resume } = fixture
    const { handle, original, representative } = await prepareReads(fixture, 'bad-replacement')
    const { agent } = handle
    const { session } = agent
    await duringNextStep(ctx, agent, () => {
      const beforeSeq = session.seq
      const beforeGeneration = session.surface.contentGeneration
      const before = meterState(ctx, session)
      const input = candidate(session, original, representative)
      const malformed = { type: 'text' as const, text: 'Malformed block', invalid: undefined }
      expect(() => replaceToolResult(session, ctx.tokenMeter, { ...input, content: [malformed] })).toThrow(/session batch member 1.*non-JSON-serializable data/)
      expect(() =>
        session.append([
          ['compaction/prune', price(ctx, original)],
          ['tool/result', original.data, { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [SessionSeq(0)] }],
        ])
      ).toThrow(/sourceEventSeqs must include every shadowed surface node/)
      expect(session.seq).toBe(beforeSeq)
      expect(session.surface.contentGeneration).toBe(beforeGeneration)
      expect(session.surface.nodes).toContain(original.seq)
      expect(meterState(ctx, session)).toEqual(before)
    })
    expect((await session.readEvents()).some((event) => event.type === 'compaction/prune')).toBe(false)
    await ctx.sessions.flush(session)
    const persisted = await readStored(ctx, session)
    expect(persisted).toEqual(await session.readEvents())
    await handle.dispose()
    const reopened = await resume(session.id, preset)
    expect((await reopened.agent.session.readEvents()).slice(0, persisted.length)).toEqual(persisted)
    expect(reopened.agent.session.surface.nodes).toContain(original.seq)
    await expect(readSessionSourceSpan(reopened.agent.session, originalReference(session, original))).resolves.toBe('unique 🧭 middle')
  })
})

it('recovers an orphaned shadow price and preserves original source text through replacement and manual compaction', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, model, resume } = fixture
    const { handle, original, representative, path } = await prepareReads(fixture, 'replacement-reopen')
    const originalSession = handle.agent.session
    const reference = originalReference(originalSession, original)
    const fullText = originalText(original)
    const fullReference = { ...reference, span: { ...reference.span, start: 0, end: Array.from(fullText).length } }
    const before = meterState(ctx, originalSession)
    const orphan = originalSession.append('compaction/prune', price(ctx, original))
    const afterOrphan = meterState(ctx, originalSession)
    expect(afterOrphan.breakdown).toEqual(before.breakdown)
    expect(afterOrphan.measure.totalTokens).toBe(before.measure.totalTokens)
    expect(originalSession.surface.nodes).toContain(original.seq)
    await expect(readSessionSourceSpan(originalSession, reference)).resolves.toBe('unique 🧭 middle')
    await ctx.sessions.flush(originalSession)
    expect((await readStored(ctx, originalSession)).at(-1)).toEqual(orphan)
    await handle.dispose()
    const second = await resume(originalSession.id, preset)
    const session = second.agent.session
    expect(session.surface.nodes).toContain(original.seq)
    expect(meterState(ctx, session).breakdown).toEqual(before.breakdown)
    expect(meterState(ctx, session).measure.totalTokens).toBe(before.measure.totalTokens)
    await expect(readSessionSourceSpan(session, fullReference)).resolves.toBe(fullText)

    const restoredOriginal = (await session.readEvents()).find((event) => event.type === 'tool/result' && event.seq === original.seq)
    assert.ok(restoredOriginal?.type === 'tool/result')
    expect(restoredOriginal).toEqual(original)
    let applied: Result | undefined
    const published: { readonly event: string; readonly seq: number; readonly nodes: readonly number[] }[] = []
    const stopPublication = ctx.on('session/event', (owner, event) => {
      if (owner === session && (event.type === 'compaction/prune' || event.type === 'tool/result')) {
        published.push({ event: event.type, seq: session.seq, nodes: [...session.surface.nodes] })
      }
    })
    try {
      await duringNextStep(ctx, second.agent, () => {
        const before = meterState(ctx, session)
        const input = candidate(session, restoredOriginal, representative)
        const start = session.seq
        applied = replaceToolResult(session, ctx.tokenMeter, input)
        assert.ok(applied)
        const expectedSavings = ctx.tokenMeter.estimateMessage(original.data.message) - ctx.tokenMeter.estimateMessage(applied.data.message)
        expect(expectedSavings).toBeGreaterThan(0)
        const after = meterState(ctx, session)
        expect(after.measure.totalTokens).toBe(before.measure.totalTokens - expectedSavings)
        expect(after.measure.surfaceTokens).toBe(before.measure.surfaceTokens - expectedSavings)
        expect(after.measure.surfaceDeltaTokens).toBe(before.measure.surfaceDeltaTokens - expectedSavings)
        expect(after.breakdown.messageTokens).toBe(before.breakdown.messageTokens - expectedSavings)
        expect(session.seq).toBe(start + 2)
        expect(replaceToolResult(session, ctx.tokenMeter, input)).toBeUndefined()
        expect(session.seq).toBe(start + 2)
      })
    } finally {
      stopPublication()
    }
    assert.ok(applied)
    expect(published).toEqual([
      { event: 'compaction/prune', seq: applied.seq + 1, nodes: expect.arrayContaining([applied.seq, representative.seq]) },
      { event: 'tool/result', seq: applied.seq + 1, nodes: expect.arrayContaining([applied.seq, representative.seq]) },
    ])
    expect(published.every(({ nodes }) => !nodes.includes(original.seq))).toBe(true)
    expect(applied.data.message.id).toBe(original.data.message.id)
    expect(applied.data.message.toolCallId).toBe(original.data.message.toolCallId)
    expect(applied.data.meta).toEqual(original.data.meta)
    await expect(readToolReplacement(session, applied)).resolves.toEqual({ originalSeq: original.seq, representativeSeq: representative.seq, retained: [] })
    expect(model.requests.at(-1)?.messages).toContainEqual(applied.data.message)
    expect(model.requests.at(-1)?.messages).toContainEqual(representative.data.message)
    expect(model.requests.at(-1)?.messages).not.toContainEqual(original.data.message)
    const log = await session.readEvents()
    expect(log[applied.seq - 1]).toMatchObject({ type: 'compaction/prune', data: price(ctx, original) })
    expect(log[original.seq]).toEqual(original)
    await ctx.sessions.flush(session)
    expect(await readStored(ctx, session)).toEqual(log)
    const beforeReopen = meterState(ctx, session)
    await second.dispose()
    await writeFile(path, 'Changed disk content\r\n')
    const third = await resume(session.id, preset)
    const restored = third.agent.session
    expect(meterState(ctx, restored).measure.totalTokens).toBe(beforeReopen.measure.totalTokens)
    expect(meterState(ctx, restored).breakdown).toEqual(beforeReopen.breakdown)
    await expect(readSessionSourceSpan(restored, reference)).resolves.toBe('unique 🧭 middle')

    const restoredReplacement = (await restored.readEvents()).find((event) => event.type === 'tool/result' && event.seq === applied?.seq)
    assert.ok(restoredReplacement?.type === 'tool/result')
    await expect(readToolReplacement(restored, restoredReplacement)).resolves.toEqual({
      originalSeq: original.seq,
      representativeSeq: representative.seq,
      retained: [],
    })
    let revised: Result | undefined
    await duringNextStep(ctx, third.agent, () => {
      revised = replaceToolResult(restored, ctx.tokenMeter, {
        ...candidate(restored, restoredReplacement, representative),
        originalSeq: original.seq,
        retained: [reference.span],
        content: [{ type: 'text', text: 'unique 🧭 middle' }],
      })
      assert.ok(revised)
    })
    assert.ok(revised)
    expect(revised.sourceEventSeqs).toEqual([original.seq, restoredReplacement.seq])
    expect(revised.data.meta).toEqual(original.data.meta)
    const revisedSource = { originalSeq: original.seq, representativeSeq: representative.seq, retained: [reference.span] }
    await expect(readToolReplacement(restored, revised)).resolves.toEqual(revisedSource)
    expect((await restored.readEvents())[revised.seq - 1]).toMatchObject({ type: 'compaction/prune', data: price(ctx, restoredReplacement) })
    const beforeCompaction = meterState(ctx, restored)

    const engine = ctx.agentPresets.serviceFor(third.agent, 'compaction')
    assert.ok(engine instanceof FixtureCompaction)
    const compaction = await engine.compactNow(third.agent, new AbortController().signal)
    assert.ok(compaction)
    expect(compaction.shadowedSeqs).toContain(revised.seq)
    expect(compaction.shadowedSeqs).toContain(representative.seq)
    expect(restored.surface.nodes).not.toContain(revised.seq)
    expect(restored.surface.nodes).not.toContain(representative.seq)
    const compactedMeter = meterState(ctx, restored)
    expect(compactedMeter.measure.totalTokens).toBeLessThan(beforeCompaction.measure.totalTokens)
    await expect(readSessionSourceSpan(restored, reference)).resolves.toBe('unique 🧭 middle')
    expect(model.requests).toHaveLength(6)
    const afterCompaction = await restored.readEvents()
    await third.dispose()
    const fourth = await resume(restored.id, preset)
    expect((await fourth.agent.session.readEvents()).slice(0, afterCompaction.length)).toEqual(afterCompaction)
    await expect(readSessionSourceSpan(fourth.agent.session, reference)).resolves.toBe('unique 🧭 middle')
    await expect(readSessionSourceSpan(fourth.agent.session, fullReference)).resolves.toBe(fullText)
    await expect(readToolReplacement(fourth.agent.session, revised)).resolves.toEqual(revisedSource)
    const reopenedMeter = meterState(ctx, fourth.agent.session)
    expect(reopenedMeter.measure.totalTokens).toBe(compactedMeter.measure.totalTokens)
    expect(reopenedMeter.breakdown).toEqual(compactedMeter.breakdown)
  })
})

it('keeps the adopted replacement when a later session flush listener throws', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, resume } = fixture
    const { handle, original, representative } = await prepareReads(fixture, 'flush-failure')
    const { agent } = handle
    const { session } = agent
    const reference = originalReference(session, original)
    let replacement: Result | undefined
    await duringNextStep(ctx, agent, () => {
      replacement = replaceToolResult(session, ctx.tokenMeter, candidate(session, original, representative))
      assert.ok(replacement)
    })
    assert.ok(replacement)
    const adopted = await session.readEvents()
    const beforeFlush = meterState(ctx, session)
    const failure = new Error('Fixture flush listener failure')
    const stop = ctx.on('session/flush', (owner) => {
      if (owner === session) throw failure
    })
    try {
      await expect(ctx.sessions.flush(session)).rejects.toBe(failure)
      expect(session.surface.nodes).toContain(replacement.seq)
      expect(session.surface.nodes).not.toContain(original.seq)
      expect(await session.readEvents()).toEqual(adopted)
      expect(meterState(ctx, session)).toEqual(beforeFlush)
      expect(await readStored(ctx, session)).toEqual(adopted)
    } finally {
      stop()
    }
    await handle.dispose()
    const reopened = await resume(session.id, preset)
    expect(reopened.agent.session.surface.nodes).toContain(replacement.seq)
    expect(reopened.agent.session.surface.nodes).not.toContain(original.seq)
    expect((await reopened.agent.session.readEvents()).slice(0, adopted.length)).toEqual(adopted)
    await expect(readSessionSourceSpan(reopened.agent.session, reference)).resolves.toBe('unique 🧭 middle')
  })
})

it.each(['missing', 'repeated'] as const)('rejects a native JSONL replacement with %s claimed original text', async (kind) => {
  await withReadFixture(async ({ ctx, workspace, create, model, resume }) => {
    await registerReadPresets(ctx)
    await writeFile(join(workspace, 'record.txt'), 'Repeated 🧭 text\r\nRepeated 🧭 text\r\nunique 🧭 middle\r\n')
    const handle = await create('forged-' + kind, controlledReadPreset)
    const { agent } = handle
    const { session } = agent
    await readFileThroughAgent(model, agent, { file_path: 'record.txt' })
    const original = (await session.readEvents()).find((event) => event.type === 'tool/result')
    assert.ok(original?.type === 'tool/result')
    const reference = originalReference(session, original)
    const retained =
      kind === 'missing'
        ? [reference.span]
        : ['1: ', '2: '].map((line) => {
            const text = originalText(original)
            const excerpt = 'Repeated 🧭 text'
            const start = Array.from(text.slice(0, text.indexOf(line + excerpt) + line.length)).length
            return { ...reference.span, start, end: start + Array.from(excerpt).length }
          })
    const text = kind === 'missing' ? 'Only a marker references the original excerpt' : 'Repeated 🧭 text'
    let forged: Result | undefined
    await duringNextStep(ctx, agent, () => {
      const shadowPrice = {
        ...price(ctx, original),
        contaxisReplacement: { version: 1, session: reference.session, outputSeq: session.seq + 1, originalSeq: original.seq, retained },
      }
      const [, replacement] = session.append([
        ['compaction/prune', shadowPrice],
        [
          'tool/result',
          { ...original.data, message: { ...original.data.message, content: [{ type: 'text', text }] } },
          {
            surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
            sourceEventSeqs: [original.seq],
          },
        ],
      ])
      assert.ok(replacement?.type === 'tool/result')
      forged = replacement
    })
    assert.ok(forged)
    expect(model.requests.at(-1)?.messages).toContainEqual(forged.data.message)
    expect(read(ctx, session).presented.has(forged.seq)).toBe(true)

    async function assertRejected(owner: Agent, event: Result) {
      await expect(readToolReplacement(owner.session, event)).resolves.toBeUndefined()
      for (const { seq, block, start, end } of retained) {
        const command = '/contaxis recall #' + seq + ' ' + block + ' [' + start + ',' + end + ')'
        const result = await ctx.commands.execute(owner, command, [], new AbortController().signal)
        expect(result?.result).toMatchObject({ kind: 'error', text: expect.stringContaining('verified pruning history') })
      }
      expect(owner.inbox.nextStep).toHaveLength(0)
    }

    await assertRejected(agent, forged)
    await ctx.sessions.flush(session)
    expect((await readStored(ctx, session))[forged.seq]).toEqual(forged)
    await handle.dispose()
    const reopened = await resume(session.id, controlledReadPreset)
    const stored = (await reopened.agent.session.readEvents())[forged.seq]
    assert.ok(stored?.type === 'tool/result')
    await assertRejected(reopened.agent, stored)
    await expect(readSessionSourceSpan(reopened.agent.session, reference)).resolves.toBe('unique 🧭 middle')
    expect(model.requests).toHaveLength(3)
  })
})

it('verifies an ordered native log excerpt with a separate recalled slice after reopening', async () => {
  await withReadFixture(async ({ ctx, workspace, create, model, resume }) => {
    await registerReadPresets(ctx)
    const lines = Array.from({ length: 64 }, (_, index) => {
      const status = index === 31 ? 'result FAIL' : 'status idle'
      return 'log ' + String(index + 1).padStart(4, '0') + ' ' + status
    })
    await writeFile(join(workspace, 'record.txt'), lines.join('\r\n') + '\r\n')
    const handle = await create('excerpt-and-recall', controlledReadPreset)
    const { agent } = handle
    const { session } = agent
    await readFileThroughAgent(model, agent, { file_path: 'record.txt' })
    const original = (await session.readEvents()).find((event) => event.type === 'tool/result')
    assert.ok(original?.type === 'tool/result')
    await expect.poll(() => read(ctx, session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue with the failure and its context')

    const excerpt = (await session.readEvents()).find((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
    assert.ok(excerpt?.type === 'tool/result')
    const proof = await readToolReplacement(session, excerpt)
    assert.ok(proof)
    expect(proof.retained).toHaveLength(3)
    expect(originalText(excerpt)).toContain('32: log 0032 result FAIL')
    const omittedText = '16: log 0016 status idle'
    expect(originalText(excerpt)).not.toContain(omittedText)
    const beforeOffset = originalText(original).indexOf(omittedText)
    expect(beforeOffset).toBeGreaterThan(0)
    const start = Array.from(originalText(original).slice(0, beforeOffset)).length
    const span = { seq: original.seq, block: 0, start, end: start + omittedText.length }
    const command = '/contaxis recall #' + span.seq + ' 0 [' + span.start + ',' + span.end + ')'
    const signal = new AbortController().signal
    const queued = await ctx.commands.execute(agent, command, [], signal)
    expect(queued?.result).toMatchObject({ kind: 'success', text: expect.stringContaining('Queued recall') })
    await send(agent, 'Continue with the recalled record')
    const recalled = (await session.readEvents()).filter((event) => event.type === 'tool/result').at(-1)
    assert.ok(recalled)
    expect(recalled.data.message.content).toContainEqual({ type: 'text', text: omittedText })
    expect(await readToolReplacement(session, recalled)).toMatchObject({ retained: [...proof.retained, span] })

    await ctx.sessions.flush(session)
    await handle.dispose()
    const reopened = await resume(session.id, controlledReadPreset)
    expect(await readToolReplacement(reopened.agent.session, recalled)).toMatchObject({ retained: [...proof.retained, span] })
    const reported = await ctx.commands.execute(reopened.agent, command, [], signal)
    expect(reported?.result).toMatchObject({ kind: 'success', text: expect.stringContaining('Presentation is unconfirmed') })
    expect(model.requests).toHaveLength(4)
  })
})
