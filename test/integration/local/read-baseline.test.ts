import assert from 'node:assert/strict'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readSessionSourceSpan } from '../../../src/session/session-log'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import {
  controlledReadPreset,
  nativeReadPreset,
  readFileThroughAgent,
  readFixtureLines,
  registerReadPresets,
  withReadFixture,
  type ReadArgs,
  type ReadFixture,
} from '../../support/read-fixture'

async function runRead(fixture: ReadFixture, agent: Agent, args: ReadArgs, observationKind: 'present' | 'absent' | 'none' = 'present') {
  const { model, trace } = fixture
  const from = trace.length
  const requestIndex = model.requests.length
  await readFileThroughAgent(model, agent, args)
  const callTrace = trace.slice(from)
  expect(callTrace.map(({ kind }) => kind)).toEqual(observationKind !== 'none' ? ['event', 'observed', 'result', 'event'] : ['event', 'result', 'event'])
  const callEvent = callTrace.find((item) => item.kind === 'event' && item.event.type === 'tool/call')
  const resultEvent = callTrace.find((item) => item.kind === 'event' && item.event.type === 'tool/result')
  assert.ok(callEvent?.kind === 'event' && callEvent.event.type === 'tool/call' && resultEvent?.kind === 'event' && resultEvent.event.type === 'tool/result')
  const { event: call } = callEvent
  const { event: result } = resultEvent
  const observed = callTrace.find((item) => item.kind === 'observed')
  const executed = callTrace.find((item) => item.kind === 'result')
  assert.ok(executed)
  expect(observed?.observation.kind).toBe(observationKind === 'none' ? undefined : observationKind)
  if (observed) expect(observed.actor).toBe(executed.execution)

  expect(callEvent.session).toBe(agent.session)
  expect(resultEvent.session).toBe(agent.session)
  expect(call.data.name).toBe('read')
  expect(JSON.parse(call.data.arguments)).toEqual(args)
  expect(executed.execution.agent).toBe(agent)
  expect(executed.execution.name).toBe('read')
  expect(executed.execution.callId).toBe(call.data.callId)
  expect(executed.execution.rootCallId).toBe(call.data.callId)
  expect(executed.execution.parent).toBeUndefined()
  expect(executed.execution.host).toBeUndefined()
  expect(executed.execution.arguments).toEqual(args)
  expect(result.data.message.toolCallId).toBe(call.data.callId)
  expect([result.data.turn, result.data.step]).toEqual([call.data.turn, call.data.step])
  expect(result.sourceEventSeqs).toEqual([call.seq])
  expect(result.surfaceOp).toBe('append')
  expect(result.data.message.content).toEqual(executed.result.content)
  expect(result.data.message.isError).toBe(executed.result.isError)
  expect(result.data.meta).toEqual(executed.result.meta)

  expect(model.requests).toHaveLength(requestIndex + 2)
  expect(model.requests[requestIndex].toolNames).toContain('read')
  expect(model.requests[requestIndex + 1].messages).toContainEqual(result.data.message)
  const [block] = result.data.message.content
  assert.ok(result.data.message.content.length === 1 && block.type === 'text')
  return { call, result, observed, text: block.text }
}

function presentVersion(sample: Awaited<ReturnType<typeof runRead>>) {
  const observed = sample.observed
  assert.ok(observed?.observation.kind === 'present')
  expect(sample.result.data.message.isError).toBe(false)
  return { key: observed.target.targetKey, version: observed.observation.version }
}

it.each([nativeReadPreset, controlledReadPreset])('reads complete native results consistently under %s and reopens their JSONL history', async (preset) => {
  await withReadFixture(async (fixture) => {
    const { ctx, workspace, create, model, resume, trace } = fixture
    await registerReadPresets(ctx, { localManagement: false })
    const filePath = join(workspace, 'evidence.txt')
    const content = readFixtureLines
    await writeFile(filePath, content.join('\r\n') + '\r\n')
    const handle = await create(preset, preset)
    const { agent } = handle
    const native = preset === nativeReadPreset
    const engine = ctx.agentPresets.serviceFor(agent, 'compaction')
    assert.ok(engine instanceof BasicCompactionEngine)
    expect(engine.config.auto).toBe(native)
    expect(Boolean(ctx.agentPresets.serviceFor(agent, 'toolResultPruner'))).toBe(native)
    expect(ctx.get('compaction')).toBeUndefined()
    expect(ctx.get('toolResultPruner')).toBeUndefined()

    const args = { file_path: 'evidence.txt' }
    const first = await runRead(fixture, agent, args)
    const second = await runRead(fixture, agent, args)
    expect(presentVersion(first)).toEqual(presentVersion(second))
    expect(second.call.data.callId).not.toBe(first.call.data.callId)
    expect(second.result.seq).not.toBe(first.result.seq)
    expect(second.text).toBe(first.text)
    expect(first.text).toContain(content.map((text, index) => index + 1 + ': ' + text).join('\n'))
    expect(first.text).toContain('(End of file - total 64 lines)')
    expect(first.text).not.toContain('\r')
    expect(first.result.data.meta).toMatchObject({
      offset: 1,
      lines: content.map((text, index) => ({ number: index + 1, text })),
      totalLines: content.length,
    })
    expect(first.result.data.meta).toEqual(second.result.data.meta)

    const span = { seq: first.result.seq, block: 0, start: 0, end: Array.from(first.text).length }
    const middle = 'unique 🧭 middle'
    const start = Array.from(first.text.slice(0, first.text.indexOf(middle))).length
    const middleSpan = { ...span, start, end: start + Array.from(middle).length }
    await expect.poll(() => read(ctx, agent.session).presented.get(first.result.seq)?.complete).toBe(true)
    expect(read(ctx, agent.session).presented.get(first.result.seq)?.original).toEqual([expect.objectContaining({ span })])
    const saved = read(ctx, agent.session).snapshot
    expect(saved.uncertain).toBe(false)
    expect(saved.replacements).toBe(0)
    expect(saved.visible.map(({ seq }) => seq)).toEqual(agent.session.surface.nodes)
    expect(model.requests).toHaveLength(4)

    const before = await agent.session.readEvents()
    const visible = agent.session.deriveMessages()
    await ctx.sessions.flush(agent.session)
    await handle.dispose()
    await writeFile(filePath, 'Different file version\r\nwith another line\r\n')
    const reopened = await resume(agent.session.id, preset)
    const restored = reopened.agent.session
    expect(restored).not.toBe(agent.session)
    expect(restored.deriveMessages()).toEqual(visible)
    expect((await restored.readEvents()).slice(0, before.length)).toEqual(before)
    expect(read(ctx, restored).snapshot).toEqual(saved)
    expect(read(ctx, restored).presented.size).toBe(0)
    expect(trace).toHaveLength(8)
    await expect(readSessionSourceSpan(restored, { session: saved.key, span })).resolves.toBe(first.text)
    await expect(readSessionSourceSpan(restored, { session: saved.key, span: middleSpan })).resolves.toBe(middle)

    const changed = await runRead(fixture, reopened.agent, args)
    expect(presentVersion(changed).key).toBe(presentVersion(first).key)
    expect(presentVersion(changed).version).not.toBe(presentVersion(first).version)
    expect(changed.text).toContain('Different file version')
    expect(changed.text).not.toContain('unique 🧭 middle')
    expect(model.requests).toHaveLength(6)
    await expect(readSessionSourceSpan(restored, { session: saved.key, span })).resolves.toBe(first.text)
  })
})

it('separates failed reads and changed versions even when the rendered file later matches the original', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, workspace, create } = fixture
    await registerReadPresets(ctx)
    const filePath = join(workspace, 'evidence.txt')
    const args = { file_path: 'evidence.txt' }
    const { agent } = await create('read-failures', nativeReadPreset)
    await writeFile(filePath, 'same 🧭 text\r\n')
    await utimes(filePath, 1_700_000_000, 1_700_000_000)
    const first = await runRead(fixture, agent, args)
    const invalidWindow = await runRead(fixture, agent, { ...args, offset: 99 }, 'none')
    expect(invalidWindow.result.data.message.isError).toBe(true)
    expect(invalidWindow.result.data.error?.code).toBe('FS_NOT_FOUND')
    expect(invalidWindow.result.data.meta).toBeUndefined()
    await unlink(filePath)
    const missing = await runRead(fixture, agent, args, 'absent')
    expect(missing.result.data.message.isError).toBe(true)
    expect(missing.result.data.error?.code).toBe('FS_NOT_FOUND')
    expect(missing.result.data.meta).toBeUndefined()
    await writeFile(filePath, 'temporarily different contents\r\n')
    const changed = await runRead(fixture, agent, args)
    await writeFile(filePath, 'same 🧭 text\r\n')
    await utimes(filePath, 1_700_000_002, 1_700_000_002)
    const again = await runRead(fixture, agent, args)
    expect(first.text).toBe(again.text)
    expect(changed.text).not.toBe(first.text)
    expect(presentVersion(first).key).toBe(presentVersion(again).key)
    expect(presentVersion(changed).version).not.toBe(presentVersion(first).version)
    expect(presentVersion(again).version).not.toBe(presentVersion(changed).version)
    expect(presentVersion(again).version).not.toBe(presentVersion(first).version)
    expect(new Set([first, invalidWindow, missing, changed, again].map(({ result }) => result.seq)).size).toBe(5)
  })
})

it.each([
  {
    name: 'line limit',
    caps: {},
    args: { limit: 1 },
    first: 'shared line\r\nsecret first remainder\r\n',
    second: 'shared line\r\nsecret second remainder\r\n',
    marker: '(Showing lines 1-1 of 2. Use offset=2 to continue.)',
  },
  {
    name: 'line length',
    caps: { readMaxLineLength: 12 },
    args: {},
    first: 'same prefix first hidden remainder\r\n',
    second: 'same prefix second hidden remainder\r\n',
    marker: '(line truncated to 12 chars)',
  },
  {
    name: 'byte cap',
    caps: { readMaxBytes: 20 },
    args: {},
    first: 'shared line\r\nfirst hidden remainder over the byte cap\r\n',
    second: 'shared line\r\nsecond hidden remainder over the byte cap\r\n',
    marker: '(Output capped. Showing lines 1-1. Use offset=2 to continue.)',
  },
])('reports equal but incomplete native read windows at different versions ($name)', async ({ caps, args, first, second, marker }) => {
  await withReadFixture(async (fixture) => {
    const { ctx, workspace, create } = fixture
    await registerReadPresets(ctx)
    const filePath = join(workspace, 'evidence.txt')
    const input = { file_path: 'evidence.txt', ...args }
    const { agent } = await create('read-truncation', controlledReadPreset)
    await writeFile(filePath, first)
    const before = await runRead(fixture, agent, input)
    await writeFile(filePath, second)
    const after = await runRead(fixture, agent, input)
    expect(before.text).toContain(marker)
    expect(after.text).toBe(before.text)
    expect(before.result.data.meta).toEqual(after.result.data.meta)
    expect(presentVersion(before).key).toBe(presentVersion(after).key)
    expect(presentVersion(before).version).not.toBe(presentVersion(after).version)
    expect(after.result.seq).not.toBe(before.result.seq)
  }, caps)
})

it('keeps same call IDs distinct across concurrent native and controlled sessions', async () => {
  await withReadFixture(async ({ ctx, workspace, create, model, trace }) => {
    await registerReadPresets(ctx)
    await writeFile(join(workspace, 'a.txt'), 'A-specific 🧭 evidence\r\n')
    await writeFile(join(workspace, 'b.txt'), 'B-specific 🔎 evidence\r\n')
    const { agent: first } = await create('native', nativeReadPreset)
    const { agent: second } = await create('controlled', controlledReadPreset)

    expect(ctx.agentPresets.serviceFor(first, 'compaction')).not.toBe(ctx.agentPresets.serviceFor(second, 'compaction'))
    const callId = 'same-provider-call-id'
    const actors = [
      { agent: first, path: 'a.txt', expected: 'A-specific 🧭 evidence' },
      { agent: second, path: 'b.txt', expected: 'B-specific 🔎 evidence' },
    ]
    for (const { agent, path } of actors) model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: path }, callId } })
    await Promise.all(actors.map(({ agent }) => send(agent, 'Read the record')))
    expect(trace).toHaveLength(8)
    const executions = trace.filter((item) => item.kind === 'result')
    const observations = trace.filter((item) => item.kind === 'observed')
    expect(executions).toHaveLength(2)
    expect(observations).toHaveLength(2)
    expect(executions[0].execution.token).not.toBe(executions[1].execution.token)

    for (const { agent, path, expected } of actors) {
      const executed = executions.find(({ execution }) => execution.agent === agent)
      assert.ok(executed)
      expect(executed.execution.callId).toBe(callId)
      expect(executed.execution.arguments).toEqual({ file_path: path })
      const observed = observations.find(({ actor }) => actor === executed.execution)
      assert.ok(observed)
      expect(observed.observation.kind).toBe('present')
      const result = (await agent.session.readEvents()).find((event) => event.type === 'tool/result')
      assert.ok(result)
      expect(result.data.message.toolCallId).toBe(callId)
      expect(result.data.message.content).toEqual(executed.result.content)
      expect(result.data.meta).toMatchObject({ path: ctx.fs.processPath(observed.target), lines: [{ number: 1, text: expected }] })
      const requests = model.requests.filter(({ sessionId }) => sessionId === agent.session.id)
      expect(requests).toHaveLength(2)
      expect(requests[1].messages).toContainEqual(result.data.message)
      await expect.poll(() => read(ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
    }
  })
})

it('retains the successful filesystem observation when post-execute alters the final allowed text', async () => {
  await withReadFixture(async (fixture) => {
    const { ctx, workspace, create } = fixture
    await registerReadPresets(ctx)
    await writeFile(join(workspace, 'evidence.txt'), 'original 🧭 record\r\n')
    const { agent } = await create('read-projected', nativeReadPreset)
    ctx.on('tools/post-execute', (execution, result, next) => {
      if (execution.name !== 'read' || result.isError) return next()
      return Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'Allowed fixture projection' }] })
    })
    const sample = await runRead(fixture, agent, { file_path: 'evidence.txt' })
    expect(sample.observed?.observation.kind).toBe('present')
    expect(sample.result.data.message.isError).toBe(false)
    expect(sample.text).toBe('Allowed fixture projection')
    expect(sample.result.data.meta).toMatchObject({ lines: [{ number: 1, text: 'original 🧭 record' }] })
  })
})
