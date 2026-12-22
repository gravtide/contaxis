import type { Agent } from '@deepseek-ai/dsh-agent'
import { createSystemMessage, createUserMessage, type ToolSchema, type UserMessage } from '@deepseek-ai/dsh-llm'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { historyToolName } from '../../../src/recovery/evidence'
import { formatRecallSpan, recallSourceKind } from '../../../src/recovery/recall'
import type { SourceSpan } from '../../../src/session/sources'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../support/read-fixture'

interface Intent {
  readonly spans: readonly SourceSpan[]
  readonly locks: number[]
  valid(): boolean
  accepts(input: readonly UserMessage[]): boolean
}

const probes = vi.hoisted(() => new WeakMap<Agent, Intent>())
const slices = vi.hoisted(() => vi.fn())

// The production preset's parser and dispatch guard are owned by the host integration.
vi.mock(import('../../../src/dsh/recall/recall'), async (importOriginal) => {
  const original = await importOriginal()
  return {
    ...original,
    createRecallHandler(ctx, manage, options) {
      const recall = original.createRecallHandler(ctx, manage, options)
      const declarations = new WeakMap<AbortSignal, readonly ToolSchema[]>()
      ctx.on('system-prompt/assemble', (_input, { signal, toolStep }, next) => {
        if (signal && toolStep) declarations.set(signal, toolStep.declarations)
        return next()
      })
      ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
        const decision = await next()
        const probe = probes.get(agent)
        if (probe && decision.kind === 'enter' && probe.accepts(decision.messages)) {
          const input = decision.messages.filter(({ source }) => source.kind !== recallSourceKind)
          const stage = { turn, step, input, spans: probe.spans, valid: probe.valid, tools: declarations.get(signal) }
          await recall.stageAutomatic(agent, stage, signal)
          probe.locks.push(...(recall.lockedSeqs(agent) ?? []))
        }
        return decision
      })
      return recall
    },
  }
})

vi.mock(import('../../../src/dsh/recall/automatic-recall-position'), async (importOriginal) => {
  const original = await importOriginal()
  return {
    ...original,
    async inspectRecall(ctx, agent, ref, automatic) {
      const prepared = await original.inspectRecall(ctx, agent, ref, automatic)
      if (!automatic || prepared.kind !== 'replace') return prepared
      return {
        ...prepared,
        original: {
          ...prepared.original,
          read(part) {
            slices(part)
            return prepared.original.read(part)
          },
        },
      }
    },
  }
})

const composition = { engine: ContaxisEngine, preset }
const file = 'assembly.txt'
const exact = '16: Operator memo 🧭 and the original evidence.'
const prompt = 'Check the original text.'
const signal = () => new AbortController().signal
const evidence = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
const results = async (agent: Agent) => (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')

async function readSource({ ctx, create, model, workspace }: Parameters<Parameters<typeof withCapacityFixture>[0]>[0], name: string) {
  const lines = readFixtureLines.map((line, index) => (index === 15 ? exact.slice(4) : line))
  await writeFile(join(workspace, file), lines.join('\r\n') + '\r\n')
  const handle = await create(name, capacityPresets.managed)
  const { agent } = handle
  await readFileThroughAgent(model, agent, { file_path: file })
  const [original] = await results(agent)
  await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
  const [text] = evidence(original.data.message.content)
  assert.ok(text && text.includes(exact))
  const start = Array.from(text.slice(0, text.indexOf(exact))).length
  const span = { seq: original.seq, block: 0, start, end: start + Array.from(exact).length }
  return { handle, agent, original, span, text }
}

function activate(agent: Agent, spans: readonly SourceSpan[], valid = () => true) {
  const locks: number[] = []
  probes.set(agent, { spans, valid, locks, accepts: (input) => input.some(({ content }) => evidence(content).includes(prompt)) })
  return locks
}

async function duplicate(model: Parameters<Parameters<typeof withCapacityFixture>[0]>[0]['model'], agent: Agent, seq: SessionSeq) {
  await readFileThroughAgent(model, agent, { file_path: file }, 'Read this file again.')
  await send(agent, 'Continue.')
  const [, representative] = await results(agent)
  const replacement = (await results(agent)).find((event) => event.surfaceOp !== 'append' && event.sourceEventSeqs?.includes(seq))
  assert.ok(replacement)
  return { replacement, representative }
}

it('joins touching manual and automatic additions in one original-position write and reuses them after reopening', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model, resume, workspace } = fixture
    const { handle, agent, original, span } = await readSource(fixture, 'assembly-merge')
    const { replacement, representative } = await duplicate(model, agent, original.seq)
    const locks = activate(agent, [span, { ...span, start: span.start + 10 }])
    const manual = '/contaxis recall #' + span.seq + ' 0 [' + span.start + ',' + (span.start + 16) + ')'
    expect((await ctx.commands.execute(agent, manual, [], signal()))?.result.text).toContain('Queued recall')
    const count = (await results(agent)).length
    const requests = model.requests.length

    await send(agent, prompt)
    expect(model.requests).toHaveLength(requests + 1)
    expect(locks).toEqual(expect.arrayContaining([original.seq, replacement.seq, representative.seq]))
    const output = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    assert.ok(output?.role === 'tool')
    const content = evidence(output.content)
    expect(content.filter((block) => block.startsWith('\nHistorical tool evidence'))).toHaveLength(1)
    expect(content.filter((block) => block === exact)).toHaveLength(1)
    const adopted = (await results(agent)).at(-1)!
    expect(await results(agent)).toHaveLength(count + 1)
    expect(adopted.data.message.id).toBe(original.data.message.id)
    await expect.poll(() => read(ctx, agent.session).presented.has(adopted.seq)).toBe(true)

    await writeFile(join(workspace, file), 'Changed disk content')
    await ctx.sessions.flush(agent.session)
    await handle.dispose()
    const reopened = (await resume(agent.id, capacityPresets.managed)).agent
    activate(reopened, [span])
    const reads = slices.mock.calls.length
    await send(reopened, prompt)
    expect(slices).toHaveBeenCalledTimes(reads)
    expect(await results(reopened)).toHaveLength(count + 1)
    expect(model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)).toEqual(adopted.data.message)
  }, composition)
})

it('leaves an over-budget automatic increment optional, skips repeat slicing and retries once space returns', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, original, span, text } = await readSource(fixture, 'assembly-budget')
    const { ctx, model } = fixture
    await duplicate(model, agent, original.seq)
    const target = { ...span, start: 0, end: Array.from(text).length }
    const manual = '/contaxis recall #' + span.seq + ' 0 [' + span.start + ',' + (span.start + 16) + ')'
    expect((await ctx.commands.execute(agent, manual, [], signal()))?.result.text).toContain('Queued recall')
    const base = model.requests.at(-1)!.estimatedInputTokens
    const window = base + 220
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const count = (await results(agent)).length
    activate(agent, [target])
    const readsBefore = slices.mock.calls.length
    await send(agent, prompt)
    expect(model.requests.at(-1)?.outcome).toBe('answer')
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
    expect(await results(agent)).toHaveLength(count + 1)
    expect(slices.mock.calls.length).toBeGreaterThan(readsBefore)
    expect(evidence((await results(agent)).at(-1)!.data.message.content)).toContain(Array.from(exact).slice(0, 16).join(''))
    const status = (await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text
    expect(status).toContain('Automatic recall needs')
    expect(status).toContain('[' + (span.start + 16) + ',')

    // The first retry now uses the newly adopted manual coverage in the cache key.
    await send(agent, prompt)
    const reads = slices.mock.calls.length
    await send(agent, prompt)
    expect(slices).toHaveBeenCalledTimes(reads)
    expect(await results(agent)).toHaveLength(count + 1)
    model.setRoute('fixture', { contextWindow: 100000, maxInputTokens: 100000 })
    await send(agent, prompt)
    expect(await results(agent)).toHaveLength(count + 2)
    expect((await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text).not.toContain('Recall blocked')
  }, composition)
})

it('rechecks the adapter window when it shrinks during an automatic slice read', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, original, span, text } = await readSource(fixture, 'assembly-window-change')
    await duplicate(model, agent, original.seq)
    const window = model.requests.at(-1)!.estimatedInputTokens + 220
    const count = (await results(agent)).length
    activate(agent, [{ ...span, start: 0, end: Array.from(text).length }])
    slices.mockImplementationOnce(() => model.setRoute('fixture', { contextWindow: window, maxInputTokens: window }))
    await send(agent, prompt)
    expect(model.requests.at(-1)?.outcome).toBe('answer')
    expect(await results(agent)).toHaveLength(count)
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
    expect((await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text).toContain('Automatic recall needs')
  }, composition)
})

it.each(['before-slice', 'after-slice', 'manual-over-window'] as const)('uses captured declarations after tool unload with pressure %s', async (pressure) => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, original, span, text } = await readSource(fixture, 'assembly-captured-' + pressure)
    await duplicate(model, agent, original.seq)
    const target = { ...span, end: span.start + 1450 }
    const manualEnd = pressure === 'manual-over-window' ? span.start + 750 : span.start + 16
    const manual = '/contaxis recall #' + span.seq + ' 0 [' + span.start + ',' + manualEnd + ')'
    expect((await ctx.commands.execute(agent, manual, [], signal()))?.result.text).toContain('Queued recall')

    const tool = defineTool({
      name: 'assembly_large_declaration',
      description: 'This tool checks unrelated operational conditions at the receiving site. '.repeat(45),
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
      execute: async () => 'unused',
    })
    const { name, description, parameters } = tool
    const unload = ctx.tools.register(tool)
    const off = ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
      const decision = await next()
      if (subject === agent) unload()
      return decision
    })
    const prior = model.requests.at(-1)!
    const toolCost =
      estimateToolsTokens({ config: prior, tools: [...(prior.tools ?? []), { name, description, parameters }] }) -
      estimateToolsTokens({ config: prior, tools: prior.tools })
    const inputCost = estimateMessage(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
    const window = prior.estimatedInputTokens + toolCost + inputCost + 120
    const route = { contextWindow: window, maxInputTokens: window }
    if (pressure === 'after-slice') slices.mockImplementationOnce(() => model.setRoute('fixture', route))
    else model.setRoute('fixture', route)

    activate(agent, [target])
    const before = (await results(agent)).length
    const requests = model.requests.length
    await send(agent, prompt).finally(off)
    expect(ctx.tools.get(name, agent)).toBeUndefined()
    expect(model.requests).toHaveLength(requests + 1)
    const actual = model.requests.at(-1)!
    expect(actual.toolNames).toContain(name)
    expect(actual.estimatedInputTokens).toBeLessThanOrEqual(window)
    expect(actual.outcome).toBe('answer')
    const result = actual.messages.find(({ id }) => id === original.data.message.id)
    assert.ok(result?.role === 'tool')
    const content = evidence(result.content)
    expect(content.filter((block) => block.startsWith('\nHistorical tool evidence'))).toHaveLength(pressure === 'manual-over-window' ? 0 : 1)
    if (pressure !== 'manual-over-window') expect(content).toContain(Array.from(text).slice(span.start, manualEnd).join(''))
    expect(await results(agent)).toHaveLength(before + (pressure === 'manual-over-window' ? 0 : 1))
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)
  }, composition)
})

it('prices a newly assembled system section without rerunning its provider or charging it again after admission', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, original, span } = await readSource(fixture, 'assembly-system-growth')
    const { replacement } = await duplicate(model, agent, original.seq)
    const prior = model.requests.at(-1)!
    const systemText = 'Preserve the tool identity in the report and check adjacent record numbers. '.repeat(30).trim()
    const provider = vi.fn(() => systemText)
    const removeVariable = ctx.systemPrompt.variable('recall_budget_fixture', provider)
    const removeSection = ctx.systemPrompt.section({ name: 'recall-budget-fixture', order: 10_000, text: '{{recall_budget_fixture}}' })
    const window = prior.estimatedInputTokens + estimateMessage(createSystemMessage(systemText)) + 120
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const count = (await results(agent)).length
    activate(agent, [{ ...span, end: span.start + 1450 }])
    try {
      await send(agent, prompt)
      expect(provider).toHaveBeenCalledTimes(1)
      const first = model.requests.at(-1)!
      expect(first.messages.some(({ role, content }) => role === 'system' && evidence(content).includes(systemText))).toBe(true)
      expect(first.estimatedInputTokens).toBeLessThanOrEqual(window)
      expect(first.outcome).toBe('answer')
      expect(first.messages.find(({ id }) => id === original.data.message.id)).toEqual(replacement.data.message)
      expect(await results(agent)).toHaveLength(count)
      expect((await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text).toContain('Automatic recall needs')

      const expanded = first.estimatedInputTokens + 510
      model.setRoute('fixture', { contextWindow: expanded, maxInputTokens: expanded })
      await send(agent, prompt)
      expect(provider).toHaveBeenCalledTimes(2)
      expect(model.requests.at(-1)?.outcome).toBe('answer')
      expect(await results(agent)).toHaveLength(count + 1)
    } finally {
      removeSection()
      removeVariable()
    }
  }, composition)
})

it('discards an invalidated step and distinguishes cancellation after adoption from presentation', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, original, span } = await readSource(fixture, 'assembly-invalidated')
    await duplicate(model, agent, original.seq)
    let valid = true
    activate(agent, [span], () => valid)
    const invalidate = ctx.on(
      'agent/pre-step',
      async ({ agent: subject }, next) => {
        const decision = await next()
        if (subject === agent) valid = false
        return decision
      },
      { prepend: true }
    )
    const count = (await results(agent)).length
    await send(agent, prompt).finally(invalidate)
    expect(await results(agent)).toHaveLength(count)
    valid = true

    const stop = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'tool/result' && event.surfaceOp !== 'append' && event.sourceEventSeqs?.includes(span.seq)) {
        queueMicrotask(() => agent.cancel({ kind: 'user' }))
      }
    })
    const requests = model.requests.length
    await send(agent, prompt).finally(stop)
    expect(model.requests).toHaveLength(requests)
    const adopted = (await results(agent)).at(-1)!
    expect(await results(agent)).toHaveLength(count + 1)
    expect(read(ctx, agent.session).presented.has(adopted.seq)).toBe(false)
    await send(agent, prompt)
    expect(await results(agent)).toHaveLength(count + 1)
    expect(model.requests).toHaveLength(requests + 1)
    await expect.poll(() => read(ctx, agent.session).presented.has(adopted.seq)).toBe(true)
  }, composition)
})

it('releases only optional source locks when existing hard pressure would block the request', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, original, span } = await readSource(fixture, 'assembly-hard-pressure')
    const baseline = model.requests.at(-1)!.estimatedInputTokens
    const window = baseline - 450
    assert.ok(window > 700)
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const locks = activate(agent, [span])
    const count = model.requests.length
    await send(agent, prompt)
    expect(locks).toContain(original.seq)
    expect(model.requests).toHaveLength(count + 1)
    expect(model.requests.at(-1)?.outcome).toBe('answer')
    expect(agent.session.surface.nodes).not.toContain(original.seq)
    const summary = (await agent.session.readEvents()).find((event) => event.type === 'compaction/summary')
    expect(summary?.data.shadowedSeqs).toContain(original.seq)
    expect((await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text).toContain(formatRecallSpan(span))
  }, composition)
})

it('reports a retired location to the human and clears it after verified tool delivery', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, original, span } = await readSource(fixture, 'assembly-retired')
    expect((await ctx.commands.execute(agent, '/compact', [], signal()))?.result.kind).toBe('success')
    expect(agent.session.surface.nodes).not.toContain(original.seq)
    activate(agent, [span])
    await send(agent, prompt)
    const first = model.requests.at(-1)!
    expect(first.messages.some(({ role }) => role === 'tool')).toBe(false)
    expect(first.messages.flatMap(({ content }) => evidence(content)).join('')).not.toContain(formatRecallSpan(span))
    const status = (await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text
    expect(status).toContain('Missing from the current tool evidence: ' + formatRecallSpan(span))
    expect(status).not.toContain(exact)

    model.enqueue(agent, { outcome: 'tool', tool: { name: historyToolName, arguments: span } })
    await send(agent, prompt)
    const messages = model.requests.at(-1)!.messages
    expect(
      messages
        .filter(({ role }) => role === 'tool')
        .flatMap(({ content }) => evidence(content))
        .filter((line) => line === exact)
    ).toHaveLength(1)
    expect((await ctx.commands.execute(agent, '/contaxis status', [], signal()))?.result.text).not.toContain('Recall blocked')
  }, composition)
})
