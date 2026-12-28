import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence, extractRetainedUserEvidence, readCheckpointEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { send } from '../../../support/dsh-fixture'
import { appendOffload, imageContent, installImageOffloadProjection, sendImage } from '../../../support/offload-fixture'
import { readFileThroughAgent, type ReadFixture } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const signal = () => new AbortController().signal

async function sendText(agent: Agent, prompt: string): Promise<SessionEvent<'user/message'>> {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
  await agent.whenIdle()
  const event = (await agent.session.readEvents())
    .filter((item) => item.type === 'user/message' && item.data.content.some((block) => block.type === 'text' && block.text === prompt))
    .at(-1)
  assert.ok(event?.type === 'user/message')
  return event
}

async function recordRead(fixture: ReadFixture, agent: Agent, name: string, prompt: string, lines = 55) {
  const file = name + '.log'
  const rows = Array.from({ length: lines }, (_, row) => `Reading ${row} from ${name}: the recorded diagnostic stayed within the local tolerance.`)
  await writeFile(join(fixture.workspace, file), rows.join('\n'))
  await readFileThroughAgent(fixture.model, agent, { file_path: file }, prompt)
  const result = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
  assert.ok(result?.type === 'tool/result' && !result.data.message.isError)
  return result
}

async function checkpointOf(session: Session): Promise<SessionEvent<'user/message'>> {
  const events = await session.readEvents()
  const event = events.filter((item) => item.type === 'user/message' && item.data.source.kind === 'compact-checkpoint').at(-1)
  assert.ok(event?.type === 'user/message')
  return event
}

/** Register a test-only projection that rewrites one visible node's text. */
function registerRewriteProjection(ctx: Parameters<typeof installImageOffloadProjection>[0]) {
  ctx.sessions.registerMessageProjection({
    type: 'fixture/text-rewrite',
    project(event, context) {
      const data = event.data as unknown as { seq: SessionSeq }
      const source = context.events[data.seq - context.baseSeq]
      const message = context.messages.get(data.seq) ?? (source?.type === 'user/message' ? source.data : undefined)
      if (!message) return new Map()
      return new Map([
        [
          data.seq,
          {
            ...message,
            content: message.content.map((block) => (block.type === 'text' ? { ...block, text: block.text + ' (改写)' } : block)),
          },
        ],
      ])
    },
  })
}

/** Append a rewrite event right after the observed node read, inside the same read round. */
function armRewriteOnNodeRead(session: Session, target: number, rewriteNode: number) {
  const base = session.readEvents.bind(session)
  const state = { armed: false, fired: false }
  const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
    const events = await base(from, to)
    if (state.armed && from === SessionLogOffset(target) && to === SessionLogOffset(target + 1)) {
      state.armed = false
      state.fired = true
      session.append('fixture/text-rewrite', { seq: SessionSeq(rewriteNode) })
    }
    return events
  })
  return { state, arm: () => (state.armed = true), stop: () => spy.mockRestore() }
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

/** Append a second legal offload while the first ledger suffix read of that event is in flight. */
function armOffloadOnLedgerRead(session: Session, target: number, secondNode: number) {
  const base = session.readEvents.bind(session)
  const state = { armed: false, fired: false, calls: [] as [number, number][] }
  const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
    state.calls.push([Number(from), Number(to)])
    const events = await base(from, to)
    if (state.armed && from === SessionLogOffset(target) && to === SessionLogOffset(target + 1)) {
      state.armed = false
      state.fired = true
      appendOffload(session, [{ seq: secondNode, imageIndexes: [0] }])
    }
    return events
  })
  return { state, arm: () => (state.armed = true), reset: () => (state.calls.length = 0), stop: () => spy.mockRestore() }
}

it.each(['extract', 'retained'] as const)('refuses the first %s evidence call when an unknown projection lands during its proof reads', async (entry) => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    registerRewriteProjection(ctx)
    const { agent } = await fixture.create('offload-race-' + entry, capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const text = await sendText(agent, '第一轮文本请求')
    const image = await sendImage(agent, '附图轮次的文字说明')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const armed = armRewriteOnNodeRead(session, image.seq, image.seq)
    armed.arm()
    const run = () => (entry === 'extract' ? extractEvidence(session, [text.seq], signal()) : extractRetainedUserEvidence(session, image.seq, signal()))
    await expect(run()).resolves.toBeUndefined()
    expect(armed.state.fired).toBe(true)
    await expect(run()).resolves.toBeUndefined()
    armed.stop()
  }, modules)
})

it('refuses the first checkpoint evidence call when an unknown projection lands during its proof reads', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-race-checkpoint', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    await recordRead(fixture, agent, 'east', '读取诊断报告', 55)
    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind).toBe('success')
    const checkpoint = await checkpointOf(session)
    const image = await sendImage(agent, '压缩后的附图说明')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    registerRewriteProjection(ctx)

    const armed = armRewriteOnNodeRead(session, image.seq, image.seq)
    armed.arm()
    await expect(readCheckpointEvidence(session, checkpoint.seq, signal())).resolves.toBeUndefined()
    expect(armed.state.fired).toBe(true)
    await expect(readCheckpointEvidence(session, checkpoint.seq, signal())).resolves.toBeUndefined()
    armed.stop()
  }, modules)
})

it('restores own evidence in an offload-free fork and refuses inherited-visible evidence once an offload is recorded', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const parent = await fixture.create('offload-fork-parent', capacityPresets.managed, { maxTokens: 4096 })
    const session = parent.agent.session
    await sendText(parent.agent, '父会话文本')
    const parentEvents = await session.readEvents()
    const forkFrom = async (id: string, events: readonly SessionEvent[], inherited: Session['seq']) =>
      await ctx.agents.create({
        sessionId: SessionId(id),
        meta: { isSeeded: true, parentSession: session.id },
        inheritedEventCount: inherited,
        seed: buildForkSeed(events, SessionSeq(inherited - 1)),
        parentSource: { sessionId: session.id, endSeq: inherited },
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async (scope) => {
          await ctx.agentPresets.mount(scope, capacityPresets.managed)
        },
      })

    const plain = await forkFrom('offload-fork-plain', parentEvents, session.seq)
    const plainSession = plain.agent.session
    expect(plainSession.inheritedEventCount).toBe(session.seq)
    await send(plain.agent, '分叉自有文本')
    const ownText = (await plainSession.readEvents()).filter((event) => event.type === 'user/message').at(-1)
    assert.ok(ownText?.type === 'user/message')
    // Same behaviour as the 4748e79 baseline: own evidence stays readable without offloads.
    expect((await extractEvidence(plainSession, [ownText.seq], signal()))?.map(({ text }) => text)).toEqual(['分叉自有文本'])
    await expect(extractRetainedUserEvidence(plainSession, ownText.seq, signal())).resolves.toBeUndefined()

    const inherited = await forkFrom('offload-fork-inherited', parentEvents, session.seq)
    const inheritedSession = inherited.agent.session
    expect(inheritedSession.surface.nodes).toEqual([...session.surface.nodes])
    const inheritedText = inheritedSession.surface.nodes[0]
    await expect(extractEvidence(inheritedSession, [inheritedText], signal())).resolves.toBeUndefined()
    expect(await ctx.contaxisHost.verify(inheritedSession)).toBeDefined()

    // A fork with its own offload does not skip the inherited visible prefix.
    const ownImage = plainSession.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent('分叉附图') }), {
      surfaceOp: 'append',
    })
    appendOffload(plainSession, [{ seq: ownImage.seq, imageIndexes: [0] }])
    expect(plainSession.surface.nodes).toContain(ownText.seq)
    expect(await ctx.contaxisHost.verify(plainSession)).toBeDefined()
    await expect(extractEvidence(plainSession, [ownText.seq], signal())).resolves.toBeUndefined()
    await expect(extractRetainedUserEvidence(plainSession, ownImage.seq, signal())).resolves.toBeUndefined()

    await inherited.dispose()
    await plain.dispose()
  }, modules)
})

it('refuses entries and adoption when a same-name projection keeps the shape but rewrites node text', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx, 'rewrite')
    const { agent } = await fixture.create('offload-shape-only', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const text = await sendText(agent, '第一轮文本请求')
    const image = await sendImage(agent, '被同名投影改写的附图')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    // The structural view matches the shape: both generations, node order and image marks agree.
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
    // The complete proof fails because the visible text is not the original.
    await expect(ctx.contaxisHost.verify(session)).resolves.toBeUndefined()
    await expect(extractEvidence(session, [text.seq], signal())).resolves.toBeUndefined()
    await expect(extractRetainedUserEvidence(session, image.seq, signal())).resolves.toBeUndefined()

    const before = [...session.surface.nodes]
    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind).toBe('error')
    expect(session.surface.nodes).toEqual(before)
    expect((await session.readEvents()).some((event) => event.type === 'compaction/summary')).toBe(false)
  }, modules)
})

it('reads proofs in batches when cold and only re-verifies new or changed nodes as the log grows', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-read-counts', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const appended: SessionEvent<'user/message'>[] = []
    let firstImage: SessionEvent<'user/message'> | undefined
    let secondImage: SessionEvent<'user/message'> | undefined
    let seeded = false
    const stop = ctx.on('llm/stream', (request, next) => {
      if (!seeded && request.sessionId === session.id) {
        seeded = true
        for (let index = 0; index < 180; index++)
          appended.push(
            session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `批量文本 ${index}` }] }), {
              surfaceOp: 'append',
            })
          )
        firstImage = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent('第一张附图') }), {
          surfaceOp: 'append',
        })
        secondImage = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: imageContent('第二张附图') }), {
          surfaceOp: 'append',
        })
      }
      return next()
    })
    await send(agent, '批量开场')
    stop()
    assert.ok(firstImage && secondImage && appended.length === 180)
    appendOffload(session, [{ seq: firstImage.seq, imageIndexes: [0] }])

    const target = appended[0]
    const untouched = appended[120]
    const base = session.readEvents.bind(session)
    const calls: [number, number][] = []
    const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
      calls.push([Number(from), Number(to)])
      return base(from, to)
    })
    const single = () => calls.filter(([from, to]) => to - from === 1)
    const entry = () => extractEvidence(session, [target.seq], signal())
    const reset = () => {
      calls.length = 0
    }

    reset()
    await expect(entry()).resolves.toEqual([expect.objectContaining({ seq: target.seq, text: '批量文本 0' })])
    expect(calls.some(([from, to]) => to - from > 1)).toBe(true)
    expect(single().length).toBeLessThanOrEqual(6)
    expect(calls.length).toBeLessThan(25)
    expect(calls.some(([from]) => from === untouched.seq)).toBe(false)

    reset()
    await expect(entry()).resolves.toBeDefined()
    expect(calls.length).toBeLessThanOrEqual(5)
    expect(calls.some(([from]) => from === untouched.seq)).toBe(false)

    reset()
    appendOffload(session, [{ seq: secondImage!.seq, imageIndexes: [0] }])
    await expect(entry()).resolves.toBeDefined()
    expect(single().some(([from]) => from === secondImage!.seq)).toBe(true)
    expect(calls.some(([from]) => from === untouched.seq)).toBe(false)
    expect(calls.length).toBeLessThanOrEqual(8)

    reset()
    const replaced = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '替换后的文本' }] }), {
      surfaceOp: { op: 'replace', startSeq: appended[150].seq, endSeq: appended[150].seq },
      sourceEventSeqs: [appended[150].seq],
    })
    await expect(entry()).resolves.toBeDefined()
    expect(single().some(([from]) => from === replaced.seq)).toBe(true)
    expect(calls.some(([from]) => from === untouched.seq)).toBe(false)
    expect(calls.length).toBeLessThanOrEqual(8)
    spy.mockRestore()
  }, modules)
})

it.each(['extract', 'retained'] as const)(
  'refuses the first %s evidence call when a legal offload lands during the initial ledger read, then recovers without replay',
  async (entry) => {
    await withCapacityFixture(async (fixture) => {
      const { ctx } = fixture
      installImageOffloadProjection(ctx)
      const { agent } = await fixture.create('offload-ledger-race-' + entry, capacityPresets.managed, { maxTokens: 4096 })
      const session = agent.session
      const text = await sendText(agent, '第一轮文本请求')
      const firstImage = await sendImage(agent, '第一张附图')
      const secondImage = await sendImage(agent, '第二张附图')
      await ctx.contaxisHost.verify(session)
      const firstOffload = appendOffload(session, [{ seq: firstImage.seq, imageIndexes: [0] }])
      const target = Number(firstOffload.seq)
      const ledger = armOffloadOnLedgerRead(session, target, secondImage.seq)
      ledger.arm()
      const run = () => (entry === 'extract' ? extractEvidence(session, [text.seq], signal()) : extractRetainedUserEvidence(session, firstImage.seq, signal()))
      await expect(run()).resolves.toBeUndefined()
      expect(ledger.state.fired).toBe(true)
      ledger.reset()
      if (entry === 'extract') await expect(run()).resolves.toEqual([expect.objectContaining({ seq: text.seq, text: '第一轮文本请求' })])
      else await expect(run()).resolves.toEqual([expect.objectContaining({ seq: firstImage.seq, block: 0, role: 'user', text: '第一张附图' })])
      expect(ledger.state.calls.some(([from, to]) => from === target + 1 && to === target + 2)).toBe(true)
      // No ledger replay from the log start: every read reaching past the offload comes from the pinned suffix.
      expect(ledger.state.calls.some(([from, to]) => from === 0 && to > target)).toBe(false)
      ledger.stop()
    }, modules)
  }
)

it('refuses the first checkpoint recall when a legal offload lands during the initial ledger read, then recovers without replay', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-ledger-race-checkpoint', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const east = await recordRead(fixture, agent, 'east', '读取诊断报告', 55)
    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind).toBe('success')
    const checkpoint = await checkpointOf(session)
    const firstImage = await sendImage(agent, '压缩后的第一张附图')
    const secondImage = await sendImage(agent, '压缩后的第二张附图')
    await ctx.contaxisHost.verify(session)
    const firstOffload = appendOffload(session, [{ seq: firstImage.seq, imageIndexes: [0] }])
    const target = Number(firstOffload.seq)
    const ledger = armOffloadOnLedgerRead(session, target, secondImage.seq)
    ledger.arm()
    await expect(readCheckpointEvidence(session, checkpoint.seq, signal())).resolves.toBeUndefined()
    expect(ledger.state.fired).toBe(true)
    ledger.reset()
    const sources = await readCheckpointEvidence(session, checkpoint.seq, signal())
    expect(sources?.some(({ seq, role }) => role === 'tool' && seq === east.seq)).toBe(true)
    expect(ledger.state.calls.some(([from, to]) => from === target + 1 && to === target + 2)).toBe(true)
    expect(ledger.state.calls.some(([from, to]) => from === 0 && to > target)).toBe(false)
    ledger.stop()
  }, modules)
})

it('keeps the verified ledger prefix when concurrent evidence calls pin different cursors', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-ledger-concurrent', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const text = await sendText(agent, '并发文本请求')
    const firstImage = await sendImage(agent, '并发第一张附图')
    const secondImage = await sendImage(agent, '并发第二张附图')
    await ctx.contaxisHost.verify(session)
    const firstOffload = appendOffload(session, [{ seq: firstImage.seq, imageIndexes: [0] }])
    const target = Number(firstOffload.seq)
    const base = session.readEvents.bind(session)
    const hold = gate()
    const calls: [number, number][] = []
    let held = true
    const spy = vi.spyOn(session, 'readEvents').mockImplementation(async (from, to) => {
      calls.push([Number(from), Number(to)])
      if (held && from === SessionLogOffset(target) && to === SessionLogOffset(target + 1)) {
        held = false
        await hold.promise
      }
      return base(from, to)
    })
    const first = extractEvidence(session, [text.seq], signal())
    appendOffload(session, [{ seq: secondImage.seq, imageIndexes: [0] }])
    const second = extractEvidence(session, [text.seq], signal())
    await expect(second).resolves.toEqual([expect.objectContaining({ seq: text.seq, text: '并发文本请求' })])

    hold.resolve()
    await expect(first).resolves.toBeUndefined()
    calls.length = 0
    await expect(extractEvidence(session, [text.seq], signal())).resolves.toEqual([expect.objectContaining({ seq: text.seq, text: '并发文本请求' })])
    expect(calls.some(([from, to]) => from === 0 && to > target)).toBe(false)
    spy.mockRestore()
  }, modules)
})
