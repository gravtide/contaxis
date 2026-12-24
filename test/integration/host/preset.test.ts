import type { Context } from '@deepseek-ai/cordis'
import CordisGroup from '@deepseek-ai/cordis-plugin-group'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { loadContaxis, readCommands } from '../../support/contaxis-fixture'
import { FixtureCompaction, withDshFixture } from '../../support/dsh-fixture'

function installFixturePlugins(ctx: Context) {
  ctx.loader.builtins.group = CordisGroup
  ctx.loader.builtins['fixture-compaction'] = FixtureCompaction
  ctx.loader.builtins['fixture-pruner'] = ToolResultPruner
}

function compactionGroup(id: string, auto: boolean, pruner = false): EntryOptions {
  return {
    id,
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true, toolResultPruner: true },
    config: [
      { id: id + '-engine', name: 'cordis:fixture-compaction', config: { auto } },
      ...(pruner ? [{ id: id + '-pruner', name: 'cordis:fixture-pruner' }] : []),
    ],
  }
}

function contaxis(localManagement?: boolean): EntryOptions {
  return { id: 'contaxis', name: 'cordis:contaxis-preset', ...(localManagement === undefined ? {} : { config: { localManagement } }) }
}

async function expectLocalManagement(ctx: Context, agent: Agent, status: string) {
  const result = await readCommands(ctx, agent)
  expect(result.status).toContain('Local management ' + status + '.')
}

it('uses each agent’s live preset revision after the same preset is re-registered', async () => {
  await withDshFixture(async ({ ctx, create, model }) => {
    await loadContaxis(ctx)
    installFixturePlugins(ctx)
    const id = 'revision'
    const retire = await ctx.agentPresets.register({ id, plugins: [contaxis(true), compactionGroup('compaction', false)] })
    const { agent: old } = await create('old', id)
    await retire()
    await ctx.agentPresets.register({ id, plugins: [contaxis(true), compactionGroup('compaction', true, true)] })
    const { agent: current } = await create('current', id)

    await expectLocalManagement(ctx, old, 'ready')
    await expectLocalManagement(ctx, current, 'blocked: no isolated manual compaction')
    expect(model.requests).toHaveLength(0)
  })
})

it.each([
  ['default-off', undefined, [compactionGroup('compaction', false)], 'off'],
  ['explicit-off', false, [compactionGroup('compaction', false)], 'off'],
  ['no-engine', true, [], 'blocked: no isolated manual compaction'],
  ['preset-pruner', true, [compactionGroup('compaction', false, true)], 'blocked: competing compaction or pruning'],
  ['two-engines', true, [compactionGroup('first', false), compactionGroup('second', false)], 'blocked: competing compaction or pruning'],
] as const)('gates local management for %s', async (id, enabled, groups, status) => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    installFixturePlugins(ctx)
    await ctx.agentPresets.register({ id, plugins: [contaxis(enabled), ...groups] })
    const { agent } = await create(id, id)
    await expectLocalManagement(ctx, agent, status)
  })
})

it('rejects a competing Host engine even when it publishes in another realm', async () => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    installFixturePlugins(ctx)
    await ctx.isolate('compaction').plugin(FixtureCompaction, { auto: true })
    const id = 'host-competition'
    await ctx.agentPresets.register({ id, plugins: [contaxis(true), compactionGroup('compaction', false)] })
    const { agent } = await create(id, id)
    await expectLocalManagement(ctx, agent, 'blocked: competing compaction or pruning')
  })
})

it('rejects a pruner installed in the current Agent scope', async () => {
  await withDshFixture(async ({ ctx }) => {
    await loadContaxis(ctx)
    installFixturePlugins(ctx)
    const id = 'agent-competition'
    await ctx.agentPresets.register({ id, plugins: [contaxis(true), compactionGroup('compaction', false)] })
    const { agent } = await ctx.agents.create({
      sessionId: SessionId(id),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      async setup(scope) {
        await ctx.agentPresets.mount(scope, id)
        await scope.isolate('toolResultPruner').plugin(ToolResultPruner)
      },
    })
    await expectLocalManagement(ctx, agent, 'blocked: competing compaction or pruning')
  })
})

it('keeps a preset read-only when its scope cannot reach session persistence', async () => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    installFixturePlugins(ctx)
    const id = 'missing-persistence'
    await ctx.agentPresets.register({
      id,
      plugins: [
        { id: 'no-persistence', name: 'cordis:group', group: true, isolate: { sessionPersistence: true }, config: [contaxis(true)] },
        compactionGroup('compaction', false),
      ],
    })
    const { agent } = await create(id, id)
    await expectLocalManagement(ctx, agent, 'blocked: metering or persistence unavailable')
  })
})

it('brands command output and orders the status summary before its ledger', async () => {
  await withDshFixture(async ({ ctx, create }) => {
    await loadContaxis(ctx)
    installFixturePlugins(ctx)
    const id = 'command-output'
    await ctx.agentPresets.register({ id, plugins: [contaxis(true), compactionGroup('compaction', false)] })
    const { agent } = await create(id, id)
    const signal = new AbortController().signal

    const status = await ctx.commands.execute(agent, '/ctx', [], signal)
    expect(status?.result.kind).toBe('success')
    const lines = (status?.result.text ?? '').split('\n')
    expect(lines[0]).toMatch(/^Contaxis: Agent \w+\. Estimated tokens (?:\d+|unknown)\.$/u)
    expect(lines[1]).toBe('Local management ready.')
    expect(lines[2]).toBe('')
    expect(lines[3]).toMatch(/^Visible nodes \d+\. Adopted replacements \d+\.$/u)
    expect(lines[4]).toMatch(/^Requests \d+, attempts \d+, returned \d+, failed \d+, cancelled \d+, outcome unknown \d+\.$/u)
    expect(lines[5]).toMatch(/^Presented nodes this runtime \d+\. Returned attempts with unknown range \d+\.$/u)

    const inspect = await ctx.commands.execute(agent, '/probe', [], signal)
    expect(inspect?.result.text?.split('\n')[0]).toMatch(/^Contaxis: Visible nodes \d+ of \d+ at revision \d+\. \d+ ranges? can be recalled\.$/u)
    const recall = await ctx.commands.execute(agent, '/recall 18 0 [6,15)', [], signal)
    expect(recall?.result).toMatchObject({ kind: 'error', text: 'Contaxis: Use /recall #18 0 [6,15). Run /probe to see recallable ranges.' })
    const usage = await ctx.commands.execute(agent, '/ctx nope', [], signal)
    expect(usage?.result).toMatchObject({ kind: 'error', text: 'Contaxis: /ctx does not take arguments.' })
    const probeUsage = await ctx.commands.execute(agent, '/probe nope', [], signal)
    expect(probeUsage?.result).toMatchObject({ kind: 'error', text: 'Contaxis: /probe does not take arguments.' })
    expect(await ctx.commands.execute(agent, '/contaxis status', [], signal)).toBeUndefined()
  })
})
