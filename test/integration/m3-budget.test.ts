import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { measureCapacityBudget, type CapacityBudget } from '../../src/dsh/capacity-budget'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { send } from '../support/dsh-fixture'

it('matches the first normal DSH request and reprices admitted text, route and reserve once after reopening', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model }) => {
    ctx.systemPrompt.section({ name: 'budget-test', order: 0, text: 'Do not change the recorded tool role.' })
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
    await send(agent, 'Count only this admitted input once.')
    dispose()
    expect(model.requests).toHaveLength(1)
    const first = model.requests[0]
    expect(first.maxTokens).toBe(320)
    expect(measured?.inputTokens).toBe(first.estimatedInputTokens)
    expect(measured?.systemTokens).toBe(0)
    expect(measured?.toolTokens).toBeGreaterThan(0)
    expect(measured?.admittedTokens).toBeGreaterThan(0)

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
    expect(model.requests).toHaveLength(1)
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
