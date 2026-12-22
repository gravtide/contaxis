import assert from 'node:assert/strict'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { expect } from 'vitest'
import * as host from '../../src/dsh/host'
import * as preset from '../../src/dsh/preset'
import { managedPreset } from './dsh-fixture'

export const managedDefinition: PresetDefinition = {
  id: managedPreset,
  plugins: [{ id: 'contaxis', name: 'cordis:contaxis-preset' }],
}

export async function loadContaxis(ctx: Context) {
  await ctx.plugin(host)
  await expect.poll(() => Boolean(ctx.get('contaxisHost'))).toBe(true)
  ctx.loader.builtins['contaxis-preset'] = preset
}

export function read(ctx: Context, session: Session) {
  const view = ctx.get('contaxisHost')?.read(session)
  assert.ok(view?.snapshot)
  return { ...view, snapshot: view.snapshot }
}

export async function readCommands(ctx: Context, agent: Agent) {
  const session = agent.session
  const boundary = session.seq
  const before = structuredClone(read(ctx, session))
  const messages = structuredClone(session.deriveMessages())
  const signal = new AbortController().signal
  const status = await ctx.commands.execute(agent, '/ctx', [], signal)
  const inspect = await ctx.commands.execute(agent, '/probe', [], signal)
  assert.ok(status && inspect)
  expect(status.result.kind).toBe('success')
  expect(inspect.result.kind).toBe('success')
  const events = await session.readEvents(boundary, session.seq)
  expect(events.map((event) => event.type)).toEqual(['command/run', 'command/done', 'command/run', 'command/done'])
  const runs = events.filter((event) => event.type === 'command/run')
  expect(runs.map((event) => event.data.name)).toEqual(['ctx', 'probe'])
  for (const run of runs) expect(run.data.args).toBeUndefined()
  expect(read(ctx, session)).toEqual(before)
  expect(session.deriveMessages()).toEqual(messages)
  expect(status.result.text).toBeTypeOf('string')
  expect(inspect.result.text).toBeTypeOf('string')
  assert.ok(status.result.text && inspect.result.text)
  return { status: status.result.text, inspect: inspect.result.text }
}
