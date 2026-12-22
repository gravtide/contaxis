import type { Agent } from '@deepseek-ai/dsh-agent'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createReadObserver, type ReadBinding } from '../../../../src/dsh/local/read-observation'
import { readSessionSourceSpan } from '../../../../src/session/session-log'
import { emptyPreset } from '../../../support/dsh-fixture'
import { readFileThroughAgent, withReadFixture } from '../../../support/read-fixture'

const original = 'alpha\r\nunique 🧭 middle\r\nomega\r\n'

type Fixture = Parameters<Parameters<typeof withReadFixture>[0]>[0]

type Alteration = 'policy' | 'deny' | 'cancel' | 'no-actor' | 'two-versions' | 'missing-result' | 'missing-call' | 'write' | 'wrong-owner' | 'wrong-definition'

async function setup(fixture: Fixture, alteration?: Alteration) {
  const { ctx, create, workspace } = fixture
  await ctx.agentPresets.register({ id: emptyPreset, plugins: [] })
  const { agent } = await create('read-observation', emptyPreset)
  const other = alteration === 'wrong-owner' ? (await create('other', emptyPreset)).agent : undefined
  const definition = ctx.tools.get('read', agent)
  if (!definition) throw new Error('Missing built-in read fixture')
  let binding: ReadBinding = { presetRevision: 'revision-1', fileSystem: 'local-fixture', readDefinition: definition }
  if (alteration === 'wrong-definition') binding = { ...binding, readDefinition: { ...definition } }
  const observer = createReadObserver((owner) => (owner === agent ? binding : undefined))
  if (alteration === 'policy') {
    ctx.on('tools/post-execute', (exec, _result, next) =>
      exec.name === 'read' ? Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'Policy replaced this read' }] }) : next()
    )
  }
  if (alteration === 'deny') {
    ctx.on('tools/pre-execute', (exec, next) => (exec.name === 'read' ? Promise.resolve({ kind: 'deny', reason: 'Denied by fixture' }) : next()))
  }
  ctx.on('tools/execute', observer.observeDispatch)
  ctx.on('fs/observed', (target, observed, actor) => {
    observer.onFileObservation(target, observed, alteration === 'no-actor' ? undefined : actor)
    if (alteration === 'two-versions') observer.onFileObservation(target, { kind: 'present', version: FsVersion('different') }, actor)
    if (alteration === 'write') observer.invalidateFileSystem(binding.fileSystem)
    if (alteration === 'cancel') agent.cancel({ kind: 'user' })
  })
  ctx.on('tools/result', (exec, result) => {
    if (alteration !== 'missing-result') observer.onToolResult(exec, result)
    return undefined
  })
  ctx.on('session/event', (session, event) => {
    const owner = ctx.agents.get(session.id)
    if (!owner || (alteration === 'missing-call' && event.type === 'tool/call')) return
    if (alteration === 'wrong-owner' && event.type === 'tool/result' && other) observer.onEvent(other, session, event)
    else observer.onEvent(owner, session, event)
  })
  const file = join(workspace, 'evidence.txt')
  await writeFile(file, original)
  return {
    observer,
    agent,
    file,
    rebind(revision: string) {
      binding = { ...binding, presetRevision: revision }
    },
  }
}

it('joins native read evidence to the committed result and reads the original from that event', async () => {
  await withReadFixture(async (fixture) => {
    const { observer, agent, file } = await setup(fixture)
    let pending: readonly unknown[] | undefined
    fixture.ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'tool/result') pending ??= observer.read(agent)
    })
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    expect(pending).toEqual([])
    const [first] = observer.read(agent)
    const call = fixture.trace.find((item) => item.kind === 'event' && item.event.type === 'tool/call')
    const placed = fixture.trace.find((item) => item.kind === 'event' && item.event.type === 'tool/result')
    const observed = fixture.trace.find((item) => item.kind === 'observed')
    expect(first).toMatchObject({
      kind: 'complete',
      turn: 1,
      step: 1,
      seq: placed?.kind === 'event' ? placed.event.seq : -1,
      callSeq: call?.kind === 'event' ? call.event.seq : -1,
      targetKey: observed?.target.targetKey,
      arguments: { file_path: file },
      scope: { presetRevision: 'revision-1', fileSystem: 'local-fixture' },
    })
    if (first?.kind !== 'complete' || observed?.observation.kind !== 'present') throw new Error('Complete read evidence missing')
    expect(first.version).toBe(observed.observation.version)
    const text = await readSessionSourceSpan(agent.session, first.source)
    expect(text).toContain('2: unique 🧭 middle\n3: omega')
    expect(first.source.span.end).toBe(Array.from(text ?? '').length)
    expect(fixture.model.requests).toHaveLength(2)

    await writeFile(file, 'new content with different size\r\n')
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    const second = observer.read(agent).at(-1)
    expect(second).toMatchObject({ kind: 'complete', targetKey: first.targetKey, arguments: first.arguments })
    expect(second).not.toMatchObject({ version: first.version })
    expect(await readSessionSourceSpan(agent.session, first.source)).toBe(text)
    observer.release(agent.session)
    expect(observer.read(agent)).toEqual([])
  })
})

it.each([
  ['policy', 'unverified'],
  ['deny', 'failed'],
  ['no-actor', 'unverified'],
  ['two-versions', 'unverified'],
  ['missing-result', 'unverified'],
  ['missing-call', 'unclosed'],
  ['wrong-owner', 'unclosed'],
  ['wrong-definition', 'unverified'],
  ['write', 'write'],
] as const)('keeps a barrier for %s', async (alteration, reason) => {
  await withReadFixture(async (fixture) => {
    const { observer, agent, file } = await setup(fixture, alteration)
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    expect(observer.read(agent)).toEqual([expect.objectContaining({ kind: 'barrier', reason })])
  })
})

it.each([
  ['offset', { offset: 2 }, {}],
  ['limit', { limit: 2 }, {}],
  ['per-line cap', {}, { readMaxLineLength: 8 }],
  ['byte cap', {}, { readMaxBytes: 12 }],
] as const)('does not certify incompleteness from %s as a complete read', async (_mode, args, caps) => {
  await withReadFixture(async (fixture) => {
    const { observer, agent, file } = await setup(fixture)
    await readFileThroughAgent(fixture.model, agent, { file_path: file, ...args })
    expect(observer.read(agent)).toEqual([expect.objectContaining({ kind: 'barrier', reason: 'incomplete' })])
  }, caps)
})

it('does not carry readable evidence across a preset revision or a reopened runtime session', async () => {
  await withReadFixture(async (fixture) => {
    const { observer, agent, file, rebind } = await setup(fixture)
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    expect(observer.read(agent)).toEqual([expect.objectContaining({ kind: 'complete' })])
    rebind('revision-2')
    expect(observer.read(agent)).toEqual([])
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    expect(observer.read(agent)).toEqual([
      expect.objectContaining({ kind: 'barrier', reason: 'scope-changed' }),
      expect.objectContaining({ kind: 'complete', scope: { fileSystem: 'local-fixture', presetRevision: 'revision-2' } }),
    ])
    const detached = { session: { ...agent.session } } as Agent
    expect(observer.read(detached)).toEqual([])
    observer.dispose()
    expect(observer.read(agent)).toEqual([])
  })
})

it('treats cancellation after a real observation as a barrier', async () => {
  await withReadFixture(async (fixture) => {
    const { observer, agent, file } = await setup(fixture, 'cancel')
    await readFileThroughAgent(fixture.model, agent, { file_path: file })
    expect(fixture.trace.some(({ kind }) => kind === 'observed')).toBe(true)
    expect(observer.read(agent)).toContainEqual(expect.objectContaining({ kind: 'barrier', reason: 'cancelled' }))
    expect(observer.read(agent).every(({ kind }) => kind === 'barrier')).toBe(true)
  })
})
