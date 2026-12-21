import type { Agent } from '@deepseek-ai/dsh-agent'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import ContaxisEngine from '../../src/dsh/engine'
import { extractEvidence } from '../../src/dsh/evidence'
import * as preset from '../../src/dsh/preset'
import { readToolReplacement } from '../../src/dsh/tool-replacement'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { read } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines, type ReadFixture } from '../support/read-fixture'

type Verification = (agent: Agent, signal: AbortSignal) => Promise<readonly number[] | undefined>
const obligations = vi.hoisted(() => new WeakMap<Agent, Verification>())

// The host owns projecting user decisions. Exercise the real Contaxis Engine,
// M3 cuts and DSH adapter with the raw original seqs produced by that contract.
vi.mock(import('../../src/dsh/capacity'), async (importOriginal) => {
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
    const status = await ctx.commands.execute(agent, '/contaxis status', [], signal())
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
    const locator = await ctx.commands.execute(agent, '/contaxis recall #' + retired.seq + ' 0 [0,8)', [], signal())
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
