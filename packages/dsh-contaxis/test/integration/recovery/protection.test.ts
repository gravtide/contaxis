import type { Agent } from '@deepseek-ai/dsh-agent'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../src/dsh/engine/evidence'
import * as preset from '../../../src/dsh/preset'
import { readToolReplacement } from '../../../src/dsh/local/tool-replacement'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines, type ReadFixture } from '../../support/read-fixture'

type Verification = (agent: Agent, signal: AbortSignal) => Promise<readonly number[] | undefined>
const obligations = vi.hoisted(() => new WeakMap<Agent, Verification>())

// The host owns projecting user decisions. Exercise the real Contaxis Engine,
// M3 cuts and DSH adapter with the raw original seqs produced by that contract.
vi.mock(import('../../../src/dsh/capacity/capacity'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createCapacityManagement(ctx, options) {
      return actual.createCapacityManagement(ctx, {
        ...options,
        verificationReads: (agent, signal) => obligations.get(agent)?.(agent, signal) ?? Promise.resolve([]),
      })
    },
  }
})

const composition = { engine: ContaxisEngine, preset }
const signal = () => new AbortController().signal
const results = async (agent: Agent) => (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
const summaries = async (agent: Agent) => (await agent.session.readEvents()).filter((event) => event.type === 'compaction/summary')

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function record(fixture: ReadFixture, agent: Agent, file: string, rows = 64, prompt = 'Read the ' + file + ' report.') {
  const lines = readFixtureLines.slice(0, rows).map((text) => text.replace('Fixture record', file + ' record'))
  await writeFile(join(fixture.workspace, file), lines.join('\n') + '\n')
  await readFileThroughAgent(fixture.model, agent, { file_path: file }, prompt)
  const original = (await results(agent)).filter((event) => event.surfaceOp === 'append').at(-1)
  assert.ok(original)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
  return original
}

it.each(['capacity', 'overflow'] as const)('preserves an original read replacement and its representative during %s', async (trigger) => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model, create } = fixture
    const { agent } = await create('b2-protected-' + trigger, capacityPresets.managed)
    const original = await record(fixture, agent, 'accepted.txt', 64, 'Use the first accepted.txt result for the audit.')
    await readFileThroughAgent(model, agent, { file_path: 'accepted.txt' }, 'Read the same report again.')
    const representative = (await results(agent)).filter((event) => event.surfaceOp === 'append').at(-1)
    assert.ok(representative)
    await expect.poll(() => read(ctx, agent.session).presented.get(representative.seq)?.complete).toBe(true)
    const unrelated = await record(fixture, agent, 'unrelated.txt')
    const settle = (await results(agent)).find((event) => event.surfaceOp !== 'append' && event.sourceEventSeqs?.includes(original.seq))
    assert.ok(settle)
    const proof = await readToolReplacement(agent.session, settle)
    expect(proof).toMatchObject({ originalSeq: original.seq, representativeSeq: representative.seq })

    const verify = vi.fn(async () => [original.seq])
    obligations.set(agent, verify)
    await send(agent, 'Check the schedule while the audit is pending.')
    expect(verify).not.toHaveBeenCalled()
    const window = model.requests.at(-1)!.estimatedInputTokens - 400
    model.setRoute('fixture', { contextWindow: trigger === 'overflow' ? 100_000 : window, maxInputTokens: window })
    const requests = model.requests.length
    await send(agent, 'Continue with the independent phase.')

    expect(model.requests.slice(requests).map(({ outcome }) => outcome)).toEqual(trigger === 'overflow' ? ['overflow', 'answer'] : ['answer'])
    expect(verify.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(model.requests.at(-1)?.estimatedInputTokens).toBeLessThanOrEqual(window)
    const [summary] = await summaries(agent)
    expect(await summaries(agent)).toHaveLength(1)
    expect(summary.data.shadowedSeqs).toContain(unrelated.seq)
    expect(summary.data.shadowedSeqs).not.toContain(settle.seq)
    expect(summary.data.shadowedSeqs).not.toContain(representative.seq)
    expect(model.requests.at(-1)?.messages).toContainEqual(settle.data.message)
    expect(model.requests.at(-1)?.messages).toContainEqual(representative.data.message)
    const view = read(ctx, agent.session).snapshot
    const checkpoint = view?.visible.find((node) => node.replaced.includes(unrelated.seq))
    assert.ok(checkpoint)
    expect((await extractEvidence(agent.session, [checkpoint.seq]))?.some(({ seq }) => seq === unrelated.seq)).toBe(true)
  }, composition)
})

it.each(['reopen', 'cancel', 'flush', 'open-marker'] as const)('keeps the selected manual prefix transaction safe through %s', async (mode) => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, create, model, resume } = fixture
    const handle = await create('b2-manual-prefix-' + mode, capacityPresets.managed)
    const { agent } = handle
    const archive = await record(fixture, agent, 'initial-archive.txt')
    const chosen = await record(fixture, agent, 'chosen.txt', 20)
    await send(agent, 'Wait for the next acceptance phase.')
    obligations.set(agent, async () => [chosen.seq])
    const requests = model.requests.length
    const run = () => ctx.commands.execute(agent, '/compact', [], signal())
    const controller = new AbortController()
    const stops: (() => void)[] = []
    let failed = false
    let sawSummary = false
    if (mode === 'open-marker') agent.session.append('compaction/start', { compactionId: CompactionId(randomUUID()), turn: null })
    const before = agent.session.seq
    if (mode === 'cancel' || mode === 'flush') {
      stops.push(
        ctx.on('session/event', (session, event) => {
          if (session !== agent.session) return
          if (event.type === 'compaction/start' && mode === 'cancel') agent.cancel({ kind: 'user' })
          if (event.type === 'compaction/summary') sawSummary = true
        })
      )
    }
    if (mode === 'flush') {
      stops.push(
        ctx.on('session/flush', (session) => {
          if (session === agent.session && sawSummary && !failed) {
            failed = true
            throw new Error('Fixture failed the selected compaction flush')
          }
        })
      )
    }
    const execution = await ctx.commands.execute(agent, '/compact', [], controller.signal).finally(() => stops.forEach((stop) => stop()))
    expect(execution?.result.kind).toBe(mode === 'reopen' ? 'success' : 'error')
    const events = await agent.session.readEvents(before)
    const starts = events.filter((event) => event.type === 'compaction/start')
    const ends = events.filter((event) => event.type === 'compaction/end')
    expect(model.requests).toHaveLength(requests)
    expect(agent.session.surface.nodes).toContain(chosen.seq)

    if (mode === 'open-marker') {
      expect(starts).toHaveLength(0)
      expect(ends).toHaveLength(0)
      expect(await summaries(agent)).toEqual([])
      return
    }
    expect(starts).toHaveLength(1)
    expect(ends).toHaveLength(1)
    expect(starts[0].data).toMatchObject({ turn: null, sourceCommandId: execution?.commandId })
    expect(ends[0].data.compactionId).toBe(starts[0].data.compactionId)
    if (mode === 'cancel') {
      expect(ends[0].data.error).toBeDefined()
      expect(await summaries(agent)).toEqual([])
      expect(agent.session.surface.nodes).toContain(archive.seq)
      await expect(run()).resolves.toMatchObject({ result: { kind: 'success' } })
      return
    }

    const [summary] = await summaries(agent)
    expect(summary.data.shadowedSeqs).toContain(archive.seq)
    expect(summary.data.shadowedSeqs).not.toContain(chosen.seq)
    expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(0)
    if (mode === 'flush') {
      expect((await ctx.commands.execute(agent, '/ctx', [], signal()))?.result.text).toContain('still needs a durability check')
      expect(await ctx.sessions.flush(agent.session)).toBe(true)
    }
    const id = agent.id
    await handle.dispose()
    const reopened = (await resume(id, capacityPresets.managed)).agent
    expect(reopened.session.surface.nodes).toContain(chosen.seq)
    const handoff = await extractEvidence(reopened.session, [summary.seq + 1])
    expect(handoff?.some(({ seq }) => seq === archive.seq)).toBe(true)
    expect(handoff?.some(({ seq }) => seq === chosen.seq)).toBe(false)
    expect(await summaries(reopened)).toHaveLength(1)
  }, composition)
})

it('allows status and rejects an overlapping manual command while a selected cut is compiling', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, create } = fixture
    const { agent } = await create('b2-selected-manual-concurrency', capacityPresets.managed)
    const archive = await record(fixture, agent, 'archived.txt')
    const chosen = await record(fixture, agent, 'chosen.txt', 20)
    await send(agent, 'Hold for acceptance.')
    obligations.set(agent, async () => [chosen.seq])
    const entered = gate()
    const release = gate()
    const stop = ctx.on('session/flush', async (session) => {
      if (session !== agent.session) return
      entered.resolve()
      await release.promise
    })
    const run = () => ctx.commands.execute(agent, '/compact', [], signal())
    const compacting = run()
    try {
      await Promise.race([entered.promise, compacting])
      expect((await ctx.commands.execute(agent, '/ctx', [], signal()))?.result.kind).toBe('success')
      expect((await run())?.result.kind).toBe('error')
      expect(await summaries(agent)).toEqual([])
    } finally {
      release.resolve()
      stop()
    }
    expect((await compacting)?.result.kind).toBe('success')
    const adopted = await summaries(agent)
    expect(adopted).toHaveLength(1)
    expect(adopted[0].data.shadowedSeqs).toContain(archive.seq)
    expect(adopted[0].data.shadowedSeqs).not.toContain(chosen.seq)
  }, composition)
})

it.each(['wait', 'cancel'] as const)('can %s for pending presentation during a cold manual selection', async (mode) => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, create, model, resume } = fixture
    const handle = await create('b2-manual-cold-tail', capacityPresets.managed)
    const chosen = await record(fixture, handle.agent, 'chosen.txt', 20)
    const archive = await record(fixture, handle.agent, 'inventory.txt')
    await send(handle.agent, 'Keep the independent inventory available.')
    const sessionId = handle.agent.id
    await handle.dispose()

    const { agent } = await resume(sessionId, capacityPresets.managed)
    const { session } = agent
    const readEvents = session.readEvents.bind(session)
    const entered = gate()
    const release = gate()
    let waitForVerification = false
    const delayedRead = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
      if (waitForVerification && from === SessionLogOffset(archive.seq) && to === SessionLogOffset(archive.seq + 1)) {
        waitForVerification = false
        entered.resolve()
        await release.promise
      }
      return readEvents(from, to)
    })
    model.enqueue(agent, {
      outcome: 'answer',
      async beforeReply() {
        waitForVerification = true
      },
    })
    try {
      await send(agent, 'Continue the previous verification.')
      await entered.promise
      // The pending presentation stays internal until its originals and basis are proven.
      expect(read(ctx, session).presented.get(archive.seq)).toBeUndefined()
      obligations.set(agent, async () => [chosen.seq])
      const host = ctx.contaxisHost
      const waitForPresentation = host.waitForPresentation.bind(host)
      const waiting = gate()
      const wait = vi.spyOn(host, 'waitForPresentation').mockImplementation((...args) => {
        waiting.resolve()
        return waitForPresentation(...args)
      })
      const requests = model.requests.length
      const from = session.seq
      const compacting = ctx.commands.execute(agent, '/compact', [], signal())
      try {
        await Promise.race([waiting.promise, compacting])
        expect(wait).toHaveBeenCalledExactlyOnceWith(session, expect.any(AbortSignal))
        expect(read(ctx, session).presented.get(archive.seq)).toBeUndefined()
        expect((await session.readEvents(from)).some(({ type }) => type === 'compaction/start')).toBe(false)
        if (mode === 'cancel') {
          agent.cancel({ kind: 'user' })
          expect((await compacting)?.result.kind).toBe('error')
          expect((await session.readEvents(from)).some(({ type }) => type.startsWith('compaction/'))).toBe(false)
          expect(session.surface.nodes).toEqual(expect.arrayContaining([chosen.seq, archive.seq]))
          return
        }
      } finally {
        release.resolve()
        wait.mockRestore()
      }
      const execution = await compacting
      expect(execution?.result.kind).toBe('success')
      expect(model.requests).toHaveLength(requests)
      const [start, summary, checkpoint, end] = (await session.readEvents(from)).filter((event) => !event.type.startsWith('command/'))
      expect([start.type, summary.type, checkpoint.type, end.type]).toEqual(['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
      assert.ok(start.type === 'compaction/start' && summary.type === 'compaction/summary' && end.type === 'compaction/end')
      expect(start.data).toMatchObject({ turn: null, sourceCommandId: execution?.commandId })
      expect(summary.data.shadowedSeqs).toContain(archive.seq)
      expect(summary.data.shadowedSeqs).not.toContain(chosen.seq)
      expect(checkpoint.sourceEventSeqs).toEqual([start.seq, summary.seq, ...summary.data.shadowedSeqs])
      expect(end.data).toEqual(start.data)
      expect(session.surface.nodes).toContain(chosen.seq)
      expect((await extractEvidence(session, [checkpoint.seq]))?.some(({ seq }) => seq === archive.seq)).toBe(true)
    } finally {
      release.resolve()
      delayedRead.mockRestore()
    }
  }, composition)
})

it('rechecks manual protection at adoption and lets later committed changes release the positions', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, create } = fixture
    const { agent } = await create('b2-protected-manual', capacityPresets.managed)
    const original = await record(fixture, agent, 'chosen.txt')
    const current = () => ctx.commands.execute(agent, '/compact', [], signal())
    const verify = vi.fn<Verification>().mockResolvedValue([original.seq]).mockResolvedValueOnce([])
    obligations.set(agent, verify)
    await expect(current()).resolves.toMatchObject({ result: { kind: 'error' } })
    expect(verify).toHaveBeenCalledTimes(2)
    expect(await summaries(agent)).toEqual([])
    expect(agent.session.surface.nodes).toContain(original.seq)
    await expect(current()).resolves.toMatchObject({ result: { kind: 'error' } })
    expect(await summaries(agent)).toEqual([])

    await send(agent, 'The original acceptance requirement is withdrawn.')
    verify.mockResolvedValue([])
    await expect(current()).resolves.toMatchObject({ result: { kind: 'success' } })
    expect((await summaries(agent))[0].data.shadowedSeqs).toContain(original.seq)
  }, composition)
})

it('keeps an unresolved scope from exiting and allows a verified archived origin to leave other history eligible', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, create } = fixture
    const { agent } = await create('b2-archived-read', capacityPresets.managed)
    const retired = await record(fixture, agent, 'archived.txt')
    const current = () => ctx.commands.execute(agent, '/compact', [], signal())
    const verify = vi.fn<Verification>().mockResolvedValue(undefined)
    obligations.set(agent, verify)

    await expect(current()).resolves.toMatchObject({ result: { kind: 'error' } })
    expect(await summaries(agent)).toEqual([])
    const status = await ctx.commands.execute(agent, '/ctx', [], signal())
    expect(status?.result.text).toContain('the original reads needed for verification could not be resolved')
    verify.mockResolvedValue([])
    await expect(current()).resolves.toMatchObject({ result: { kind: 'success' } })
    expect(agent.session.surface.nodes).not.toContain(retired.seq)

    const unrelated = await record(fixture, agent, 'current.txt')
    verify.mockResolvedValue([retired.seq])
    await expect(current()).resolves.toMatchObject({ result: { kind: 'success' } })
    const summary = (await summaries(agent)).at(-1)
    expect(summary?.data.shadowedSeqs).toContain(unrelated.seq)
    const block = retired.data.message.content[0]
    assert.ok(block.type === 'text')
    const locator = await ctx.commands.execute(agent, '/recall #' + retired.seq + ' 0 [0,8)', [], signal())
    expect(locator?.result.text).toContain('contaxis_recall(')
  }, composition)
})

it('protects a verified first-group result while paging an unrelated sibling', async () => {
  await withCapacityFixture(async ({ create, model, workspace }) => {
    const files = ['chosen.txt', 'long.txt']
    await writeFile(join(workspace, files[0]), 'Status verified.\n'.repeat(8))
    await writeFile(
      join(workspace, files[1]),
      Array.from({ length: 64 }, (_, index) => (index === 31 ? 'ERROR Check motor.' : 'The operational test returned to its idle setting. '.repeat(5))).join(
        '\n'
      ) + '\n'
    )
    const window = 1600
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const { agent } = await create('b2-paging', capacityPresets.managed)
    const verify = vi.fn<Verification>(async () => {
      const [first] = await results(agent)
      return first ? [first.seq] : []
    })
    obligations.set(agent, verify)
    model.enqueue(agent, { outcome: 'tool', tools: files.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
    await send(agent, 'Read both inspection logs.')
    expect(verify).toHaveBeenCalledTimes(1)
    expect(model.requests.map(({ outcome }) => outcome)).toEqual(['tool', 'answer'])
    expect(model.requests.at(-1)?.estimatedInputTokens).toBeLessThanOrEqual(window)
    const [protectedRead, optional, page] = await results(agent)
    expect(agent.session.surface.nodes).toContain(protectedRead.seq)
    expect(model.requests.at(-1)?.messages).toContainEqual(protectedRead.data.message)
    expect(await readToolReplacement(agent.session, page)).toMatchObject({ originalSeq: optional.seq })
    expect(await summaries(agent)).toEqual([])
  }, composition)
})
