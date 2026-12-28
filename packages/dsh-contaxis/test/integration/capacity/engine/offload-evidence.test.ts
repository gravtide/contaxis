import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence, extractRetainedUserEvidence, readCheckpointEvidence } from '../../../../src/dsh/engine/evidence'
import { localManagementAccess } from '../../../../src/dsh/ownership'
import * as preset from '../../../../src/dsh/preset'
import { registerHistoryTool } from '../../../../src/dsh/recall/history-tool'
import { historyToolName, historyTransfer } from '../../../../src/recovery/evidence'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { appendOffload, installImageOffloadProjection, sendImage } from '../../../support/offload-fixture'
import { readFileThroughAgent, type ReadFixture } from '../../../support/read-fixture'
import { writeFile } from 'node:fs/promises'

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
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return result
}

async function withHistoryFixture(
  run: (fixture: ReadFixture, history: Pick<NonNullable<ReturnType<typeof registerHistoryTool>>, 'inspect' | 'locate'>) => Promise<void>
) {
  let history: ReturnType<typeof registerHistoryTool>
  const managedPreset = {
    ...preset,
    async apply(ctx: Context, config: Parameters<typeof preset.apply>[1]) {
      await preset.apply(ctx, config)
      if (config?.capacityManagement) history = registerHistoryTool(ctx, (agent) => localManagementAccess(ctx, agent, true).status === 'ready')
    },
  } satisfies Plugin<{ localManagement?: boolean; capacityManagement?: boolean }>
  await withCapacityFixture(
    async (fixture) => {
      const helpers = {
        inspect: (...args: Parameters<NonNullable<typeof history>['inspect']>) => {
          assert.ok(history)
          return history.inspect(...args)
        },
        locate: (...args: Parameters<NonNullable<typeof history>['locate']>) => {
          assert.ok(history)
          return history.locate(...args)
        },
      }
      await run(fixture, helpers)
    },
    { engine: ContaxisEngine, preset: managedPreset }
  )
}

function checkpointOf(session: Session): Promise<SessionEvent<'user/message'>> {
  return session
    .readEvents()
    .then((events) => events.filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint').at(-1))
    .then((event) => {
      assert.ok(event?.type === 'user/message')
      return event
    })
}

const modules = { engine: ContaxisEngine, preset }

it('opens evidence for unrelated ranges and restores the retained text of an offloaded user message', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-evidence', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const text = await sendText(agent, '第一轮文本请求')
    const image = await sendImage(agent, '附图轮次的文字说明')
    await send(agent, '第三轮文本请求')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })

    const sources = await extractEvidence(session, [text.seq], signal())
    expect(sources?.map(({ seq, block, role, text }) => [seq, block, role, text])).toEqual([[text.seq, 0, 'user', '第一轮文本请求']])

    // Strict original-level evidence for the offloaded node and for a checkpoint over it stays closed.
    await expect(extractEvidence(session, [image.seq], signal())).resolves.toBeUndefined()
    // A text-only ordinary user message still has no retained-only evidence.
    await expect(extractRetainedUserEvidence(session, text.seq, signal())).resolves.toBeUndefined()

    const retained = await extractRetainedUserEvidence(session, image.seq, signal())
    expect(retained).toEqual([{ seq: image.seq, block: 0, role: 'user', turn: expect.any(Number), text: '附图轮次的文字说明' }])
    expect((await extractRetainedUserEvidence(session, image.seq, signal()))?.[0]).not.toHaveProperty('userReplay')
  }, modules)
})

it('refuses every evidence gate when the host projection disagrees with the ledger', async () => {
  for (const mode of ['empty', 'rewrite'] as const) {
    await withCapacityFixture(async (fixture) => {
      const { ctx } = fixture
      installImageOffloadProjection(ctx, mode)
      const { agent } = await fixture.create('offload-' + mode, capacityPresets.managed, { maxTokens: 4096 })
      const session = agent.session
      const text = await sendText(agent, '第一轮文本请求')
      const image = await sendImage(agent, '被宿主改写的图片文字')
      appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
      expect(session.surface).toMatchObject({ replaceGeneration: 0, contentGeneration: 1 })
      expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: mode === 'empty' })
      await expect(extractEvidence(session, [text.seq], signal())).resolves.toBeUndefined()
      await expect(extractRetainedUserEvidence(session, image.seq, signal())).resolves.toBeUndefined()
    }, modules)
  }
})

it('reads a checkpoint and the history tool locations after a later offload', async () => {
  await withHistoryFixture(async (fixture, history) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx)
    const { agent } = await fixture.create('offload-checkpoint', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const east = await recordRead(fixture, agent, 'east', '读取诊断报告', 55)
    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind).toBe('success')
    expect(session.surface.nodes).not.toContain(east.seq)
    const checkpoint = await checkpointOf(session)
    expect(ctx.contaxisHost.readProjected(session).snapshot).toMatchObject({ uncertain: false, offloads: 0 })

    const image = await sendImage(agent, '压缩后的附图说明')
    const base = { replace: session.surface.replaceGeneration, content: session.surface.contentGeneration }
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    expect(session.surface.replaceGeneration).toBe(base.replace)
    expect(session.surface.contentGeneration).toBe(base.content + 1)

    const sources = await readCheckpointEvidence(session, checkpoint.seq, signal())
    expect(sources?.some(({ seq, role }) => role === 'tool' && seq === east.seq)).toBe(true)
    const targeted = await readCheckpointEvidence(session, checkpoint.seq, signal(), { seq: east.seq, block: 0 })
    expect(targeted?.length).toBeGreaterThan(0)
    expect(targeted?.some(({ seq, block }) => seq === east.seq && block === 0)).toBe(true)
    await expect(readCheckpointEvidence(session, checkpoint.seq, signal(), { seq: east.seq, block: 9 })).resolves.toBeUndefined()

    const requested = { seq: east.seq, block: 0, start: 0, end: 20 }
    const location = await history.locate(agent, requested)
    expect(location).toMatchObject({ span: requested, checkpointSeq: checkpoint.seq, missing: [requested] })
    expect(await history.locate(agent, { ...requested, start: 0, end: 100000 })).toBeUndefined()

    const retained = await extractRetainedUserEvidence(session, image.seq, signal())
    expect(retained?.[0]).toMatchObject({ seq: image.seq, block: 0, role: 'user', text: '压缩后的附图说明' })
  })
})

it('withholds checkpoint evidence and history locations when the host projection is unsupported', async () => {
  await withHistoryFixture(async (fixture, history) => {
    const { ctx } = fixture
    installImageOffloadProjection(ctx, 'rewrite')
    const { agent } = await fixture.create('offload-checkpoint-rewrite', capacityPresets.managed, { maxTokens: 4096 })
    const session = agent.session
    const east = await recordRead(fixture, agent, 'east', '读取诊断报告', 55)
    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind).toBe('success')
    const checkpoint = await checkpointOf(session)
    const image = await sendImage(agent, '改写宿主的附图说明')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])
    await expect(readCheckpointEvidence(session, checkpoint.seq, signal())).resolves.toBeUndefined()
    expect(await history.locate(agent, { seq: east.seq, block: 0, start: 0, end: 20 })).toBeUndefined()
    fixture.model.enqueue(agent, { outcome: 'tool', tool: { name: historyToolName, arguments: { seq: east.seq, block: 0, start: 0, end: 20 } } })
    await send(agent, '读取历史证据')
    const result = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
    assert.ok(result?.type === 'tool/result')
    expect(result.data.message.isError).toBe(true)
    expect(result.data.message.content).toContainEqual({ type: 'text', text: expect.stringContaining('Unavailable') })
  })
})

it('serves the history tool after a later offload and across reopen', async () => {
  await withHistoryFixture(async (fixture, history) => {
    const { ctx, model, resume } = fixture
    installImageOffloadProjection(ctx)
    const created = await fixture.create('offload-history-tool', capacityPresets.managed, { maxTokens: 4096 })
    const { agent } = created
    const session = agent.session
    const east = await recordRead(fixture, agent, 'east', '读取诊断报告', 55)
    const block = east.data.message.content[0]
    assert.ok(block?.type === 'text')
    const points = Array.from(block.text)
    const compacted = await ctx.commands.execute(agent, '/compact', [], signal())
    expect(compacted?.result.kind).toBe('success')
    const checkpoint = await checkpointOf(session)
    const image = await sendImage(agent, '压缩后的附图说明')
    appendOffload(session, [{ seq: image.seq, imageIndexes: [0] }])

    const requested = { seq: east.seq, block: 0, start: 0, end: 400 }
    expect(points.length).toBeGreaterThan(requested.end)
    expect(await history.locate(agent, requested)).toMatchObject({ checkpointSeq: checkpoint.seq, missing: [requested], presented: [] })
    model.enqueue(agent, { outcome: 'tool', tool: { name: historyToolName, arguments: requested } })
    await send(agent, '读取历史证据')
    const result = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
    assert.ok(result?.type === 'tool/result')
    expect(result.data.message.isError).toBe(false)
    const proof = historyTransfer.parse(result.data.meta)
    assert.ok(proof)
    expect(proof.returned).toEqual(requested)
    expect(result.data.message.content).toContainEqual({ type: 'text', text: points.slice(proof.returned.start, proof.returned.end).join('') })
    expect(await history.locate(agent, requested)).toMatchObject({ missing: [], presented: [proof.returned] })

    await ctx.sessions.flush(session)
    await created.dispose()
    const reopened = await resume(session.id, capacityPresets.managed)
    expect(await history.locate(reopened.agent, requested)).toMatchObject({ checkpointSeq: checkpoint.seq, missing: [], presented: [] })
    const later = { seq: east.seq, block: 0, start: requested.end, end: requested.end + 200 }
    expect(await history.locate(reopened.agent, later)).toMatchObject({ checkpointSeq: checkpoint.seq, missing: [later], presented: [] })
    model.enqueue(reopened.agent, { outcome: 'tool', tool: { name: historyToolName, arguments: later } })
    await send(reopened.agent, '重开后再次读取历史证据')
    const again = (await reopened.agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
    assert.ok(again?.type === 'tool/result')
    expect(again.data.message.isError).toBe(false)
    const second = historyTransfer.parse(again.data.meta)
    assert.ok(second)
    expect(second).toMatchObject({ checkpointSeq: checkpoint.seq, returned: later })
    expect(again.data.message.content).toContainEqual({ type: 'text', text: points.slice(later.start, later.end).join('') })
    expect(ctx.contaxisHost.readProjected(reopened.agent.session).snapshot).toMatchObject({ uncertain: false, offloads: 1 })
  })
})
