import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createSystemMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { measureCapacityBudget, type CapacityBudget } from '../../../../src/dsh/capacity/capacity-budget'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent } from '../../../support/read-fixture'

it('matches the first normal DSH request and reprices admitted text, route and reserve once after reopening', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model }) => {
    let providerRuns = 0
    ctx.systemPrompt.section({
      name: 'budget-test',
      order: 0,
      text: () => {
        providerRuns++
        return 'Do not change the recorded tool role.'
      },
    })
    const handle = await create('budget-real-admission', capacityPresets.local, { maxTokens: 320 })
    const { agent } = handle
    let measured: CapacityBudget | undefined
    const dispose = ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (step.agent !== agent || decision.kind !== 'enter') return decision
      measured = await measureCapacityBudget({
        agent,
        signal: step.signal,
        target: step.modelSelection,
        admitted: decision.messages,
      })
      return decision
    })
    await send(agent, 'First request with no committed system price.')
    expect(measured).toBeUndefined()
    const before = providerRuns
    await send(agent, 'Count only this admitted input once.')
    expect(providerRuns - before).toBe(1)
    dispose()
    await send(agent, 'Control request without a budget preview.')
    expect(providerRuns - before).toBe(2)
    expect(model.requests).toHaveLength(3)
    const priced = model.requests[1]
    expect(priced.maxTokens).toBe(320)
    expect(measured?.inputTokens).toBe(priced.estimatedInputTokens)
    expect(measured?.systemTokens).toBeGreaterThan(0)
    expect(measured?.toolTokens).toBeGreaterThan(0)
    expect(measured?.admittedTokens).toBeGreaterThan(0)
    expect(measured?.rebuildKnown).toBe(false)

    await ctx.sessions.flush(agent.session)
    const id = agent.session.id
    await handle.dispose()
    const restored = await resume(id, capacityPresets.local, { maxTokens: 240 })
    const nextAgent = restored.agent
    const added = createUserMessage({ content: [{ type: 'text', text: 'One pending natural input.' }], source: { kind: 'user' } })
    const committed = nextAgent.session.deriveMessages().find((message): message is UserMessage => message.role === 'user')
    expect(committed).toBeDefined()
    model.setRoute('smaller', { contextWindow: 3400 })
    nextAgent.model.select({ provider: 'fixture', model: 'smaller' })
    const target = { provider: 'fixture', model: 'smaller', maxTokens: 240 }
    const budget = await measureCapacityBudget({
      agent: nextAgent,
      signal: new AbortController().signal,
      admitted: [committed!, added],
      target,
      recallTokens: 71,
      systemRebuildTokens: 43,
      marginTokens: 9,
    })
    expect(budget).toBeDefined()
    expect(budget?.pricingKey).not.toBe(measured?.pricingKey)
    expect(budget?.route).toMatchObject({ window: 3400, outputTokens: 240, config: target })
    expect(budget?.admittedTokens).toBe(ctx.tokenMeter.estimateMessage(added))
    expect(budget!.inputTokens).toBe(budget!.committedTokens + budget!.admittedTokens + 71 + 43)
    expect(budget!.B + budget!.fixedTokens).toBe(3400 - 240 - 9)
    expect(budget!.U + budget!.fixedTokens).toBe(budget!.inputTokens)
    expect(budget?.rebuildKnown).toBe(true)
    expect(model.requests).toHaveLength(3)
  })
})

it('prices a real failed attempt without recharging the logged input or requesting another model call', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('budget-real-overflow', capacityPresets.local)
    model.setRoute('fixture', { contextWindow: 900, maxInputTokens: 30 })
    let measured: CapacityBudget | undefined
    const dispose = ctx.on('agent/request-error', async (input, next) => {
      if (input.agent === agent) {
        measured = await measureCapacityBudget({ agent, signal: input.signal, admitted: [], phase: 'request-error' })
      }
      return next()
    })
    await send(agent, 'Long input '.repeat(40))
    dispose()
    expect(model.requests).toHaveLength(1)
    expect(model.requests[0].outcome).toBe('overflow')
    expect(measured?.admittedTokens).toBe(0)
    expect(measured?.inputTokens).toBe(model.requests[0].estimatedInputTokens)
    const log = await agent.session.readEvents()
    expect(log.filter((event) => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
  })
})

it('previews first-time natural inputs and tool results once per logical request, then restores confirmed growth from JSONL', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    const { createGrowthTracker } = await import('../../../../src/dsh/capacity/growth')
    const tracker = createGrowthTracker(ctx, { maxAgeTurns: 2 })
    const handle = await create('growth-real-retry', capacityPresets.local)
    const { agent } = handle
    const previews: { turn: number; step: number; samples: readonly number[] }[] = []
    const pre = ctx.on('agent/pre-step', async (input, next) => {
      const decision = await next()
      if (input.agent !== agent || decision.kind !== 'enter') return decision
      const budget = await measureCapacityBudget({
        agent,
        signal: input.signal,
        admitted: decision.messages,
        target: input.modelSelection,
        systemRebuildTokens: 0,
      })
      if (budget) {
        const samples = await tracker.preview(agent, input.signal, input, budget, decision.messages)
        previews.push({ turn: input.turn, step: input.step, samples })
      }
      return decision
    })
    let retried: readonly number[] | undefined
    const errors = ctx.on('agent/request-error', async (input, next) => {
      if (input.agent !== agent || retried !== undefined) return next()
      const budget = await measureCapacityBudget({ agent, signal: input.signal, admitted: [], phase: 'request-error' })
      if (!budget) return next()
      retried = await tracker.preview(agent, input.signal, input, budget, [])
      return { kind: 'retry' }
    })

    model.enqueue(agent, { outcome: 'overflow' }, { outcome: 'answer' })
    await send(agent, 'Initial prompt stays one sample across retry')
    expect(retried).toEqual(previews[0].samples)
    expect(retried).toHaveLength(1)
    expect(model.requests).toHaveLength(2)
    const first = await tracker.read(agent, new AbortController().signal)
    expect(first?.samples).toEqual(retried)
    errors()

    await send(agent, 'Second, independent prompt')
    await writeFile(join(workspace, 'growth-evidence.txt'), 'Fresh tool evidence that was absent from the previous request')
    await readFileThroughAgent(model, agent, { file_path: 'growth-evidence.txt' })
    const toolPreview = previews.find(({ turn, step }) => turn === 3 && step === 2)
    expect(toolPreview?.samples).toHaveLength(3)
    expect(toolPreview?.samples.at(-1)).toBeGreaterThan(0)
    const confirmed = await tracker.read(agent, new AbortController().signal)
    expect(confirmed?.samples).toEqual(toolPreview?.samples)
    pre()

    await ctx.sessions.flush(agent.session)
    const id = agent.session.id
    await handle.dispose()
    const reopened = await resume(id, capacityPresets.local)
    const tracked = createGrowthTracker(ctx, { maxAgeTurns: 2 })
    expect(await tracked.read(reopened.agent, new AbortController().signal)).toEqual(confirmed)
    const signal = new AbortController().signal
    const budget = (await measureCapacityBudget({ agent: reopened.agent, signal, admitted: [] }))!
    expect(await tracked.preview(reopened.agent, signal, { turn: 6, step: 1 }, budget, [])).toEqual([])
    model.setRoute('new-growth-route', { contextWindow: 1900 })
    reopened.agent.model.select({ provider: 'fixture', model: 'new-growth-route' })
    const switched = (await measureCapacityBudget({ agent: reopened.agent, signal, admitted: [] }))!
    expect(await tracked.preview(reopened.agent, signal, { turn: 4, step: 1 }, switched, [])).toEqual([])
  })
})

it('charges a supplied delayed system update once without invoking its provider during the preview', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('budget-late-system', capacityPresets.local)
    await send(agent, 'Commit the original system prompt')
    const update = 'Only use the local evidence records and preserve the path unchanged. '.repeat(5).trim()
    let providerRuns = 0
    ctx.systemPrompt.section({
      name: 'budget-late-system',
      order: 1000,
      text: () => {
        providerRuns++
        return update
      },
    })
    let withoutReserve: CapacityBudget | undefined
    let withReserve: CapacityBudget | undefined
    const dispose = ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (step.agent !== agent || decision.kind !== 'enter') return decision
      const request = { agent, signal: step.signal, target: step.modelSelection, admitted: decision.messages }
      withoutReserve = await measureCapacityBudget(request)
      withReserve = await measureCapacityBudget({ ...request, systemRebuildTokens: ctx.tokenMeter.estimateMessage(createSystemMessage(update)) })
      return decision
    })
    await send(agent, 'Use the new instructions')
    dispose()
    expect(providerRuns).toBe(1)
    expect(withoutReserve?.rebuildKnown).toBe(false)
    expect(withReserve?.rebuildKnown).toBe(true)
    expect(withReserve!.inputTokens - withoutReserve!.inputTokens).toBe(ctx.tokenMeter.estimateMessage(createSystemMessage(update)))
    expect(withReserve?.inputTokens).toBe(model.requests.at(-1)?.estimatedInputTokens)
  })
})
