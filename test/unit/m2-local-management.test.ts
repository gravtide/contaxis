import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createLocalManagement } from '../../src/dsh/local-management'
import { readToolReplacement } from '../../src/dsh/tool-replacement'
import { loadContaxis, managedDefinition, read } from '../support/contaxis-fixture'
import { send, withDshFixture, type DshFixture } from '../support/dsh-fixture'
import { controlledReadPreset, nativeReadPreset, readFileThroughAgent, readFixtureLines, registerReadPresets, withReadFixture } from '../support/read-fixture'

function presented(ctx: Parameters<typeof read>[0], agent: Agent) {
  return [...read(ctx, agent.session).presented.values()].filter((receipt) => receipt.complete).length > 0
}

async function setup(fixture: DshFixture) {
  const { ctx, create, workspace } = fixture
  await registerReadPresets(ctx, { localManagement: false })
  let blocked = false
  const manage = createLocalManagement(ctx, (agent) => {
    const presets = ctx.agentPresets
    const engine = presets.serviceFor(agent, 'compaction')
    return (
      !blocked &&
      presets.composedPreset(agent.ctx) === controlledReadPreset &&
      engine instanceof BasicCompactionEngine &&
      engine.config.auto === false &&
      !presets.serviceFor(agent, 'toolResultPruner')
    )
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'enter') await manage(agent, signal)
    return decision
  })
  const { agent } = await create('local-management', controlledReadPreset)
  const file = join(workspace, 'records.txt')
  return {
    agent,
    file,
    block(value: boolean) {
      blocked = value
    },
  }
}

async function results(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
}

it('reduces the earlier native read, keeps the replacement representative and its durable source, and leaves Standard alone', async () => {
  await withReadFixture(async (fixture) => {
    const { agent, file } = await setup(fixture)
    await writeFile(file, readFixtureLines.join('\r\n') + '\r\n')
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    await expect.poll(() => presented(fixture.ctx, agent)).toBe(true)
    const [first] = await results(agent)
    expect(first.surfaceOp).toBe('append')
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    const [source, representative, replacement] = await results(agent)
    expect(source.seq).toBe(first.seq)
    expect(representative.surfaceOp).toBe('append')
    expect(replacement.surfaceOp).toEqual({ op: 'replace', startSeq: source.seq, endSeq: source.seq })
    expect(await readToolReplacement(agent.session, replacement)).toEqual({ originalSeq: source.seq, representativeSeq: representative.seq, retained: [] })
    const sent = fixture.model.requests.at(-1)?.messages
    expect(sent).toContainEqual(representative.data.message)
    expect(sent).toContainEqual(replacement.data.message)
    expect(sent).not.toContainEqual(first.data.message)
    expect(fixture.model.requests).toHaveLength(4)
    expect((await agent.session.readEvents()).filter((event) => event.type === 'compaction/prune')).toHaveLength(1)

    await expect.poll(() => read(fixture.ctx, agent.session).presented.get(representative.seq)?.complete).toBe(true)
    const reads = vi.spyOn(agent.session, 'readEvents')
    await send(agent, 'Continue without reading')
    await send(agent, 'Continue again without reading')
    const observed = new Set<number>([source.seq, representative.seq, replacement.seq])
    expect(reads.mock.calls.filter(([seq]) => seq !== undefined && observed.has(seq))).toEqual([])
    reads.mockRestore()
    expect(await results(agent)).toHaveLength(3)
    const { agent: native } = await fixture.create('native-read', nativeReadPreset)
    await readFileThroughAgent(fixture.model, native, { file_path: file })
    await readFileThroughAgent(fixture.model, native, { file_path: file })
    expect(await Promise.all((await results(native)).map((event) => readToolReplacement(native.session, event)))).toEqual([undefined, undefined])

    const [persisted] = await (async () => {
      const handle = await fixture.ctx.sessionPersistence.open(agent.session.id, 'read')
      try {
        return (await handle.read(source.seq, 1)).events
      } finally {
        await handle.close()
      }
    })()
    expect(persisted).toEqual(first)
  })
})

it('does not retry a finished evaluation until a new native read arrives', async () => {
  await withReadFixture(async (fixture) => {
    const { agent, file } = await setup(fixture)
    await writeFile(file, readFixtureLines.join('\n') + '\n')
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    const [first] = await results(agent)
    await expect.poll(() => read(fixture.ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
    const reads = vi.spyOn(agent.session, 'readEvents')
    await send(agent, 'Evaluate the original')
    expect(reads.mock.calls.filter(([seq]) => Number(seq) === first.seq)).toHaveLength(1)
    reads.mockClear()
    await send(agent, 'Continue without reading')
    await send(agent, 'Continue once more')
    expect(reads.mock.calls.filter(([seq]) => Number(seq) === first.seq)).toEqual([])
    reads.mockRestore()

    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    const [, representative, replacement] = await results(agent)
    expect(await readToolReplacement(agent.session, replacement)).toMatchObject({ originalSeq: first.seq, representativeSeq: representative.seq })
  })
})

it('records retained exact spans for a known log after full presentation', async () => {
  await withReadFixture(async (fixture) => {
    const { agent, file } = await setup(fixture)
    const rows = Array.from({ length: 60 }, (_, i) => 'log ' + String(100000 + i) + (i === 24 ? ' result FAIL' : ' status idle'))
    await writeFile(file, rows.join('\r\n') + '\r\n')
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    await expect.poll(() => presented(fixture.ctx, agent)).toBe(true)
    expect(await results(agent)).toHaveLength(1)
    await send(agent, 'Continue after the log')
    const [source, replacement] = await results(agent)
    expect(replacement).toBeDefined()
    const metadata = await readToolReplacement(agent.session, replacement)
    expect(metadata).toMatchObject({ originalSeq: source.seq, retained: expect.any(Array) })
    expect(metadata?.representativeSeq).toBeUndefined()
    const sourceBlock = source.data.message.content[0]
    const replacementBlock = replacement.data.message.content[0]
    if (sourceBlock.type !== 'text' || replacementBlock.type !== 'text') throw new Error('Expected tool text')
    for (const { start, end } of metadata?.retained ?? []) expect(replacementBlock.text).toContain(Array.from(sourceBlock.text).slice(start, end).join(''))
    expect(replacementBlock.text).toContain('log 100024 result FAIL')
    expect(replacementBlock.text).not.toContain('log 100010 status idle')
    expect(fixture.model.requests).toHaveLength(3)
  })
})

it.each(['different-version', 'failed-read', 'truncated', 'flush-error', 'ownership-changed'] as const)('retains native originals across %s', async (mode) => {
  await withReadFixture(async (fixture) => {
    const { agent, file, block } = await setup(fixture)
    const full = readFixtureLines.join('\n') + '\n'
    await writeFile(file, full)
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    await expect.poll(() => presented(fixture.ctx, agent)).toBe(true)
    if (mode === 'different-version') {
      // Identical model text after newline normalization, different file size/version.
      await writeFile(file, readFixtureLines.join('\r\n') + '\r\n')
    }
    if (mode === 'failed-read') await readFileThroughAgent(fixture.model, agent, { file_path: file + '.missing' })
    const stop =
      mode === 'flush-error' || mode === 'ownership-changed'
        ? fixture.ctx.on('session/flush', () => {
            if (mode === 'flush-error') throw new Error('Fixture flush failure')
            block(true)
          })
        : undefined
    try {
      await readFileThroughAgent(fixture.model, agent, { file_path: file, ...(mode === 'truncated' ? { limit: 2 } : {}) })
      expect((await results(agent)).every((event) => event.surfaceOp === 'append')).toBe(true)
    } finally {
      stop?.()
    }
  })
})

class FixtureFileSystem extends LocalFileSystem {
  override async stat(target: FsTarget, signal?: AbortSignal) {
    const info = await super.stat(target, signal)
    return info && { ...info, version: FsVersion('fixed-for-fixture') }
  }
}

it('observes a scoped-only real read and stops at a different result under the same version', async () => {
  await withDshFixture(async (fixture) => {
    const { ctx, workspace, create, model } = fixture
    await ctx.plugin(FixtureFileSystem, { cwd: workspace })
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
    await loadContaxis(ctx)
    const preset = 'scoped-m2'
    Object.assign(ctx.loader.builtins, {
      'fixture-scoped-fs': toolFs,
      'fixture-scoped-engine': BasicCompactionEngine,
      'fixture-scoped-management': {
        apply(scope: typeof ctx) {
          const manage = createLocalManagement(scope, (agent) => {
            const engine = ctx.agentPresets.serviceFor(agent, 'compaction')
            return ctx.agentPresets.composedPreset(agent.ctx) === preset && engine instanceof BasicCompactionEngine && engine.config.auto === false
          })
          scope.on('agent/pre-step', async ({ agent, signal }, next) => {
            const decision = await next()
            if (decision.kind === 'enter') await manage(agent, signal)
            return decision
          })
        },
      },
    })
    await ctx.agentPresets.register({
      id: preset,
      plugins: [
        ...managedDefinition.plugins,
        { id: 'fixture-engine', name: 'cordis:fixture-scoped-engine', isolate: { compaction: true }, config: { auto: false } },
        { id: 'read', name: 'cordis:fixture-scoped-fs', config: { write: false, edit: false, readImage: false, applyPatch: false } },
        { id: 'management', name: 'cordis:fixture-scoped-management' },
      ],
    })
    const { agent } = await create('scoped-read', preset)
    expect(ctx.tools.get('read')).toBeUndefined()
    expect(ctx.tools.get('read', agent)).toBeDefined()
    const file = join(workspace, 'records.txt')
    const a = readFixtureLines.join('\n') + '\n'
    const b = a.replace('unique 🧭 middle', 'different middle')
    await writeFile(file, a)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [first] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
    await writeFile(file, b)
    await readFileThroughAgent(model, agent, { file_path: file })
    await writeFile(file, a)
    await readFileThroughAgent(model, agent, { file_path: file })
    const three = await results(agent)
    expect(three).toHaveLength(3)
    expect(three.map((event) => event.surfaceOp)).toEqual(['append', 'append', 'append'])
    await expect.poll(() => read(ctx, agent.session).presented.get(three[2].seq)?.complete).toBe(true)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [, , consecutive, representative, replacement] = await results(agent)
    expect(await readToolReplacement(agent.session, replacement)).toMatchObject({ originalSeq: consecutive.seq, representativeSeq: representative.seq })
    expect(model.requests).toHaveLength(8)
  })
})
