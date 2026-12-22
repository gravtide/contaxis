import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import Engine from '../../../src/dsh/engine/engine'
import { localManagementAccess } from '../../../src/dsh/ownership'
import * as preset from '../../../src/dsh/preset'
import { installRequestInputGuard, type GuardedInput } from '../../../src/dsh/local/request-input-guard'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { send } from '../../support/dsh-fixture'

const query = '首次读取 record.txt 的第 16 行原文是什么？'
const alternative = '只处理新版。'

function body(message: { content: UserMessage['content'] }) {
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
}

function user(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

function change(ctx: Context, subject: Agent, mode: 'replace' | 'same-id' | 'reject') {
  return ctx.on(
    'agent/pre-step',
    async ({ agent }, next) => {
      const result = await next()
      if (agent !== subject || result.kind !== 'enter' || !result.messages.some((message) => body(message) === query)) return result
      if (mode === 'reject') return { kind: 'reject' }
      const replacement = user(alternative)
      return {
        ...result,
        messages: result.messages.map((message) =>
          body(message) !== query ? message : mode === 'same-id' ? { ...message, content: replacement.content } : replacement
        ),
      }
    },
    { prepend: true }
  )
}

it.each(['inner-change', 'outer-change', 'outer-refusal'] as const)('replays the unguarded %s ordering in the real driver', async (mode) => {
  await withCapacityFixture(
    async ({ ctx, create, model }) => {
      const { agent } = await create(mode, capacityPresets.managed)
      const staged: string[] = []
      const consumed: string[] = []
      let pending: { turn: number; step: number; text: string } | undefined
      if (mode === 'inner-change') change(ctx, agent, 'replace')
      ctx.on(
        'agent/pre-step',
        async ({ agent: subject, messages, turn, step }, next) => {
          const decision = await next()
          if (subject === agent && decision.kind === 'enter' && decision.messages.some((message) => messages.includes(message) && body(message) === query)) {
            pending = { turn, step, text: query }
            staged.push(query)
          }
          return decision
        },
        { prepend: true }
      )
      ctx.on('agent/request', async ({ agent: subject, turn, step }, next) => {
        const config = await next()
        if (subject === agent && pending?.turn === turn && pending.step === step) consumed.push(pending.text)
        return config
      })
      if (mode !== 'inner-change') change(ctx, agent, mode === 'outer-refusal' ? 'reject' : 'replace')

      await send(agent, query)
      if (mode === 'outer-refusal') {
        expect(staged).toEqual([query])
        expect(consumed).toEqual([])
        expect(model.requests).toEqual([])
        expect((await agent.session.readEvents()).some(({ type }) => type === 'user/message')).toBe(false)
      } else {
        expect(model.requests[0].messages).toContainEqual(expect.objectContaining({ role: 'user', content: user(alternative).content }))
        expect(consumed).toEqual(mode === 'outer-change' ? [query] : [])
      }
    },
    { engine: Engine, preset }
  )
})

function guardedPreset() {
  const staged: { agent: Agent; input: GuardedInput }[] = []
  const consumed: typeof staged = []
  const pending = new WeakMap<Agent, (typeof staged)[number] & { turn: number; step: number; signal: AbortSignal }>()
  return {
    staged,
    consumed,
    modules: {
      engine: Engine,
      bindPresetPolicy: false,
      preset: {
        ...preset,
        async apply(ctx: Context, config: NonNullable<Parameters<typeof preset.apply>[1]>) {
          await preset.apply(ctx, config)
          const guard = await installRequestInputGuard(
            ctx,
            (agent) => localManagementAccess(ctx, agent, config.localManagement === true).status === 'ready',
            async ({ agent, turn, step, signal }, _decision, input) => {
              if (!input) return
              staged.push({ agent, input })
              pending.set(agent, { agent, input, turn, step, signal })
            }
          )
          assert.ok(guard)
          guard.registerRequest(async ({ agent, turn, step, signal }, next) => {
            const config = await next()
            const batch = pending.get(agent)
            if (batch?.turn === turn && batch.step === step && batch.signal === signal && batch.input.valid()) {
              consumed.push({ agent, input: batch.input })
              pending.delete(agent)
            }
            return config
          })
        },
      },
    },
  }
}

it.each(['replace', 'same-id', 'reject'] as const)('protects the batch after a late prepend can %s and resumes after unload', async (mode) => {
  const { staged, consumed, modules } = guardedPreset()
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create(mode, capacityPresets.managed)
    await send(agent, 'Ready.')
    const queued = user(query)
    const off = change(ctx, agent, mode)
    agent.followup(queued)
    await agent.whenIdle()
    off()
    if (mode === 'reject') {
      expect(model.requests).toHaveLength(1)
      agent.inbox.clear()
    } else {
      expect(model.requests).toHaveLength(2)
      const actual = model.requests.at(-1)?.messages.at(-1)
      expect(actual?.content).toEqual(user(alternative).content)
      expect(actual?.id === queued.id).toBe(mode === 'same-id')
    }
    expect(staged.map(({ input }) => input.text)).toEqual(['Ready.'])
    expect(consumed.map(({ input }) => input.text)).toEqual(['Ready.'])

    await send(agent, query)
    expect(staged.map(({ input }) => input.text)).toEqual(['Ready.', query])
    expect(consumed.map(({ input }) => input.text)).toEqual(['Ready.', query])
    expect(staged.at(-1)?.input.valid()).toBe(false)
  }, modules)
})

it('invalidates an open batch for applicable registrations and keeps unrelated scoped changes out', async () => {
  const { staged, consumed, modules } = guardedPreset()
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('scoped-order', capacityPresets.managed)
    const { agent: other } = await create('unrelated-order', capacityPresets.native)
    let own: (() => boolean) | undefined
    let unrelated: (() => boolean) | undefined
    const monitor = ctx.on('agent/pre-step', async ({ agent: subject, messages }, next) => {
      const decision = await next()
      if (subject !== agent) return decision
      if (messages.some((message) => body(message) === 'Other scope.')) unrelated ??= change(other.ctx, other, 'replace')
      if (messages.some((message) => body(message) === query)) own ??= change(ctx, agent, 'replace')
      return decision
    })

    await send(agent, 'Other scope.')
    expect(consumed.map(({ input }) => input.text)).toEqual(['Other scope.'])
    await send(other, query)
    expect(model.requests.at(-1)?.messages.at(-1)?.content).toEqual(user(alternative).content)
    expect(staged.every((batch) => batch.agent === agent)).toBe(true)
    await send(agent, query)
    expect(model.requests.at(-1)?.messages.at(-1)?.content).toEqual(user(query).content)
    expect(staged.map(({ input }) => input.text)).toEqual(['Other scope.'])

    own?.()
    unrelated?.()
    monitor()
    await send(agent, query)
    expect(consumed.map(({ input }) => input.text)).toEqual(['Other scope.', query])
  }, modules)
})

it('discards a cancelled batch and consumes the next genuine request only', async () => {
  const { staged, consumed, modules } = guardedPreset()
  await withCapacityFixture(async ({ ctx, create, model }) => {
    const { agent } = await create('cancel-order', capacityPresets.managed)
    const stop = ctx.on('agent/request', async ({ agent: subject }, next) => {
      const result = await next()
      if (subject === agent) agent.cancel({ kind: 'user' })
      return result
    })
    await send(agent, query)
    stop()
    expect(staged.map(({ input }) => input.text)).toEqual([query])
    expect(consumed).toEqual([])
    expect(staged[0].input.valid()).toBe(false)
    expect(model.requests).toHaveLength(0)
    expect((await agent.session.readEvents()).some(({ type }) => type === 'user/message')).toBe(false)

    agent.inbox.clear()
    await send(agent, 'Continue normally.')
    expect(consumed.map(({ input }) => input.text)).toEqual(['Continue normally.'])
    expect(model.requests).toHaveLength(1)
  }, modules)
})

it('keeps an in-flight request valid when a sibling rebinds the shared preset listener', async () => {
  const { consumed, modules } = guardedPreset()
  await withCapacityFixture(async ({ ctx, create }) => {
    const { agent } = await create('guard-first-sibling', capacityPresets.managed)
    const { agent: sibling } = await create('guard-second-sibling', capacityPresets.managed)
    let offSibling: (() => boolean) | undefined
    const off = ctx.on('agent/request', async ({ agent: subject }, next) => {
      const result = await next()
      if (subject === agent) {
        offSibling = sibling.ctx.on('agent/request', (_request, proceed) => proceed(), { prepend: true })
        await send(sibling, 'Sibling request.')
      }
      return result
    })
    try {
      await send(agent, query)
      expect(consumed.map(({ input }) => input.text)).toEqual(['Sibling request.', query])
    } finally {
      offSibling?.()
      off()
    }
  }, modules)
})
