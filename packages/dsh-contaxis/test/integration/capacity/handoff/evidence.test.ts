import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { buildForkSeed, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { compileHandoff, handoffModel, handoffProvider } from '../../../../src/compaction/handoff'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import { replaceToolResult } from '../../../../src/dsh/local/tool-replacement'
import { requiredToolSpans } from '../../../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { loadContaxis, managedDefinition } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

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

type PreparedHandoff = NonNullable<ReturnType<typeof compileHandoff>>

async function saveCheckpoint(agent: Agent, engine: BasicCompactionEngine, seqs: readonly SessionSeq[]) {
  const calls = agent.session.seq
  let result: Awaited<ReturnType<BasicCompactionEngine['compactRegion']>> | undefined
  // Use the host transaction during a genuine open turn. Its only hook selects a local summary.
  const stop = agent.ctx.on('agent/pre-step', async ({ agent: owner, signal, step }, next) => {
    if (owner === agent && step === 1) result = await engine.compactRegion(seqs[0], seqs[seqs.length - 1], agent, signal)
    return next()
  })
  try {
    await send(agent, 'Continue with the recorded evidence')
  } finally {
    stop()
  }
  assert.ok(result)
  const checkpoint = (await agent.session.readEvents(calls)).find(
    (event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint' && event.data.source.compactionId === result?.compactionId
  )
  assert.ok(checkpoint)
  return { checkpoint, result }
}

it('rebuilds recursively compacted source material through committed checkpoints after JSONL reopen', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, workspace, model }) => {
    const path = join(workspace, 'checkpoint-evidence.log')
    await writeFile(path, readFixtureLines.join('\n'))
    const prepared = new WeakMap<Agent, PreparedHandoff>()
    class EvidenceFixtureCompaction extends BasicCompactionEngine {
      async summarize(_input: unknown, agent: Agent) {
        const compiled = prepared.get(agent)
        assert.ok(compiled)
        return { summary: [{ type: 'text' as const, text: compiled.text }], rawOutput: compiled.rawOutput, provider: handoffProvider, model: handoffModel }
      }
    }
    await loadContaxis(ctx)
    ctx.loader.builtins['fixture-evidence-engine'] = EvidenceFixtureCompaction
    await ctx.agentPresets.register({
      id: 'fixture-evidence-compaction',
      plugins: [
        { id: 'compaction', name: 'cordis:fixture-evidence-engine', isolate: { compaction: true }, config: { auto: false } },
        ...managedDefinition.plugins,
      ],
    })
    const handle = await create('m3-checkpoint-replay', 'fixture-evidence-compaction')
    const { agent } = handle
    const { session } = agent
    const engine = ctx.agentPresets.serviceFor(agent, 'compaction')
    assert.ok(engine instanceof EvidenceFixtureCompaction)
    await readFileThroughAgent(model, agent, { file_path: path }, 'Verify the older diagnostic record.')
    const firstTurn = await readTurn(agent)
    const firstRange = session.surface.nodes.slice(firstTurn.index, firstTurn.index + 4)
    const firstSources = await extractEvidence(session, firstRange)
    assert.ok(firstSources)
    expect(firstSources.map(({ role }) => role)).toEqual(['user', 'tool', 'assistant'])
    expect(firstSources[1].text).toContain('unique 🧭 middle')
    const hardToolSpan = { seq: firstSources[1].seq, block: 0, start: 0, end: 4 }
    expect(requiredToolSpans(firstSources, [hardToolSpan])).toEqual([hardToolSpan])
    expect(compileHandoff({ sources: firstSources, required: [hardToolSpan] })).toBeUndefined()
    const firstCompiled = compileHandoff({ sources: firstSources, required: [] })
    assert.ok(firstCompiled)
    expect(firstCompiled.text).not.toContain('unique 🧭 middle')
    prepared.set(agent, firstCompiled)
    const before = model.requests.length
    const { checkpoint: first } = await saveCheckpoint(agent, engine, firstRange)
    expect(model.requests).toHaveLength(before + 1)
    await expect(extractEvidence(session, [first.seq])).resolves.toEqual(firstSources)

    await readFileThroughAgent(model, agent, { file_path: path }, 'Check the diagnostic again in a later turn.')
    const secondRange = session.surface.nodes.slice(session.surface.nodes.indexOf(first.seq))
    const secondSources = await extractEvidence(session, secondRange)
    assert.ok(secondSources)
    expect(secondSources.slice(0, firstSources.length)).toEqual(firstSources)
    expect(secondSources.filter(({ role }) => role === 'tool')).toHaveLength(2)
    const secondCompiled = compileHandoff({ sources: secondSources, required: [] })
    assert.ok(secondCompiled)
    prepared.set(agent, secondCompiled)
    const { checkpoint: second, result } = await saveCheckpoint(agent, engine, secondRange)
    expect(result.shadowedSeqs[0]).toBe(first.seq)
    await expect(extractEvidence(session, [second.seq])).resolves.toEqual(secondSources)
    await ctx.sessions.flush(session)
    await handle.dispose()

    await writeFile(path, 'Current file is a different version.')
    const reopened = await resume(session.id, 'fixture-evidence-compaction')
    const restored = reopened.agent.session
    await expect(extractEvidence(restored, [second.seq])).resolves.toEqual(secondSources)
    expect(
      model.requests
        .at(-1)
        ?.messages.flatMap(({ content }) => content)
        .some((block) => block.type === 'text' && block.text.includes('unique 🧭 middle'))
    ).toBe(false)

    const readEvents = restored.readEvents.bind(restored)
    const reads = vi.spyOn(restored, 'readEvents')
    for (const corrupt of [
      (event: SessionEvent<'compaction/summary'>) => ({ ...event, data: { ...event.data, shadowedSeqs: [...event.data.shadowedSeqs].reverse() } }),
      (event: SessionEvent<'compaction/summary'>) => ({
        ...event,
        data: {
          ...event.data,
          rawOutput: [{ type: 'text' as const, text: JSON.stringify({ ...secondCompiled.manifest, schema: 'contaxis-handoff/future' }) }],
        },
      }),
      (event: SessionEvent<'compaction/summary'>) => ({
        ...event,
        data: {
          ...event.data,
          rawOutput: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ...secondCompiled.manifest,
                sources: secondCompiled.manifest.sources.map((source, index) => (index === 0 ? { ...source, digest: '0'.repeat(64) } : source)),
              }),
            },
          ],
        },
      }),
      (event: SessionEvent<'compaction/summary'>) => ({ ...event, data: { ...event.data, model: 'external-summarizer' } }),
    ]) {
      reads.mockImplementation(async (from, to) => {
        return (await readEvents(from, to)).map((event) => (event.type === 'compaction/summary' && event.seq === result.summarySeq ? corrupt(event) : event))
      })
      await expect(extractEvidence(restored, [second.seq])).resolves.toBeUndefined()
    }
    reads.mockRestore()
    const parentEvents = await restored.readEvents()
    const fork = await ctx.agents.create({
      sessionId: SessionId('m3-inherited-evidence'),
      meta: { isSeeded: true, parentSession: restored.id },
      inheritedEventCount: restored.seq,
      seed: buildForkSeed(parentEvents, SessionSeq(restored.seq - 1)),
      parentSource: { sessionId: restored.id, endSeq: restored.seq },
    })
    expect(fork.agent.session.surface.nodes).toContain(second.seq)
    await expect(extractEvidence(fork.agent.session, [second.seq])).resolves.toBeUndefined()
    await fork.dispose()
  })
})
