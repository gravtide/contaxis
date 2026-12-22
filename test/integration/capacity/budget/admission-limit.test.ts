import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { send } from '../../../support/dsh-fixture'

const modules = { engine: ContaxisEngine, preset }
const oversized = 'Pending input. ' + 'x'.repeat(12000)

async function status(ctx: Context, agent: Agent) {
  const command = await ctx.commands.execute(agent, '/contaxis status', [], new AbortController().signal)
  return command?.result.text
}

it.each([false, true])('returns oversized ordinary input without admitting it (prior request: %s)', async (setup) => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    model.setRoute('fixture', { contextWindow: 1200, maxInputTokens: 1200 })
    const { agent } = await create('admission-limit', capacityPresets.managed)
    if (setup) await send(agent, 'Setup')
    const { session } = agent
    const before = model.requests.length
    const surface = [...session.surface.nodes]
    await send(agent, oversized)

    expect(model.requests).toHaveLength(before)
    expect(session.surface.nodes).toEqual(surface)
    const rows = await session.readEvents()
    expect(
      rows.filter((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === oversized))
    ).toHaveLength(0)
    expect(agent.inbox.nextTurn).toEqual([expect.objectContaining({ content: [{ type: 'text', text: oversized }] })])
    expect(rows.at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: expect.stringMatching(/shorten|split/i) } } },
    })
    const reported = await status(ctx, agent)
    expect(reported).toMatch(/does not fit/i)
    expect(reported).not.toContain(oversized)

    agent.cancel({ kind: 'user' })
    await send(agent, 'Use this short replacement input.')
    expect(model.requests).toHaveLength(before + 1)
    expect(model.requests.at(-1)?.outcome).toBe('answer')
    expect(
      model.requests.at(-1)?.messages.some((message) => message.content.some((block) => block.type === 'text' && block.text.includes('Pending input.')))
    ).toBe(false)
    expect(await status(ctx, agent)).not.toMatch(/does not fit/i)
  }, modules)
})

it.each(['output', 'system', 'tools'] as const)('reports an impossible first request with fixed %s costs', async (fixed) => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    model.setRoute('fixture', { contextWindow: fixed === 'tools' ? 64 : 1200 })
    if (fixed === 'system') {
      ctx.systemPrompt.section({ name: 'fixture-fixed-system-cost', order: 0, text: 'Required system instruction. '.repeat(210) })
    }
    const { agent } = await create('fixed-cost', capacityPresets.managed, fixed === 'output' ? { maxTokens: 1300 } : undefined)
    await send(agent, 'A short instruction.')
    expect(model.requests).toEqual([])
    expect(agent.session.requestHeader()).toBeUndefined()
    expect(agent.session.surface.nodes).toEqual([])
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(await status(ctx, agent)).toContain('fixed request costs do not fit')
  }, modules)
})

it('reports hard pressure when removing any old history would lose required original text', async () => {
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('required-original', capacityPresets.managed)
    const oldInput = 'This original user instruction must be kept exactly. '.repeat(175)
    await send(agent, oldInput)
    const before = [...agent.session.surface.nodes]
    model.setRoute('fixture', { contextWindow: 1200, maxInputTokens: 1200 })
    await send(agent, 'The short follow-up fits by itself.')
    expect(agent.session.surface.nodes).toEqual(before)
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(model.requests).toHaveLength(1)
    expect(await status(ctx, agent)).toContain('no safe reduction is available')
  }, modules)
})
