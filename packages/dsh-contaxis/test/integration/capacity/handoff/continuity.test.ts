import assert from 'node:assert/strict'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseHandoffManifest } from '../../../../src/compaction/handoff'
import ContaxisEngine, { readCompactionAdoption } from '../../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { historyToolName } from '../../../../src/recovery/evidence'
import { readSessionSourceSpan } from '../../../../src/session/session-log'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import type { ReadFixture } from '../../../support/read-fixture'
import { readFileThroughAgent } from '../../../support/read-fixture'

const route = { contextWindow: 4_450 }
const outputReservation = 256
const initial = 'Keep the archive on amber paper.'
const latest = 'Keep the archive on matte paper.'
const corrected = `Correction: replace my earlier instruction "${initial}" with "${latest}".`
const misspelled = 'Correction: replace my earlier instruction "Keep the archive on umber paper." with "Keep the archive on glossy paper.".'
const requirement = '保留失败行及其定位，归档前必须核对来源版本。'
const historicalLine = '回路校准失败 🧭，offset ≈ 17 mV (verify again)'
const history = [
  initial,
  requirement,
  'Summarize the remaining calibration tasks for the afternoon shift.',
  corrected,
  '核对北侧仪表的异常；临时复测不代表验收完成。',
  misspelled,
  'Record the audit exceptions for the overnight review.',
  '确认归档仍待审批；保持监测记录与审批备注分开。',
  'Check the adverse readings before certifying the record.',
  '准备移交，保留未决事项与必要证据。',
]
const filename = (index: number) => `calibration-${Math.floor(index / 2) + 11}.txt`

function contents(index: number) {
  const unit = Math.floor(index / 2) + 11
  return (
    Array.from({ length: 64 }, (_, row) =>
      row === 0 && unit === 11
        ? 'Preflight 🧪 finished.'
        : row === 31 && unit === 11
          ? historicalLine
          : `Circuit ${unit}, measurement ${row + 1}: stable reading within the recorded tolerance.`
    ).join('\r\n') + '\r\n'
  )
}

async function populate(fixture: ReadFixture) {
  for (let index = 0; index < history.length; index += 2) await writeFile(join(fixture.workspace, filename(index)), contents(index))
}

function firstRead(events: readonly SessionEvent[]) {
  const event = events.find((event) => event.type === 'tool/result' && event.surfaceOp === 'append')
  assert.ok(event?.type === 'tool/result' && event.data.message.isError === false)
  return event
}

async function replay(fixture: ReadFixture, agent: Agent) {
  const { ctx, model } = fixture
  const start = model.requests.length
  model.setRoute('fixture', route)
  for (const [index, input] of history.entries()) {
    const requestBoundary = model.requests.length
    await readFileThroughAgent(model, agent, { file_path: filename(index) }, input)
    const log = await agent.session.readEvents()
    const lastResult = log.filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
    const user = log.filter((event) => event.type === 'user/message' && event.data.source.kind === 'user').at(-1)
    assert.ok(user?.type === 'user/message')
    expect(user.data.content).toEqual([{ type: 'text', text: input }])
    const firstRequest = model.requests.slice(requestBoundary).find(({ purpose }) => purpose === undefined)
    expect(firstRequest?.messages.some(({ id }) => id === user.data.id)).toBe(true)
    assert.ok(lastResult?.type === 'tool/result')
    await expect.poll(() => read(ctx, agent.session).presented.get(lastResult.seq)?.complete).toBe(true)
    expect(log.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }

  const events = await agent.session.readEvents()
  const summaries = events.filter((event) => event.type === 'compaction/summary')
  const checkpoints = events.filter((event) => event.type === 'user/message' && event.surfaceOp !== 'append' && event.data.source.kind === 'compact-checkpoint')
  const requests = model.requests.slice(start)
  const main = requests.filter(({ purpose }) => purpose === undefined)
  expect(main).toHaveLength(history.length * 2)
  expect(main.every(({ outcome }) => outcome !== 'overflow')).toBe(true)
  return {
    events,
    summaries,
    checkpoints,
    messages: main.at(-1)!.messages,
    metrics: {
      peak: Math.max(...main.map(({ estimatedInputTokens }) => estimatedInputTokens)),
      last: main.at(-1)!.estimatedInputTokens,
      total: main.reduce((sum, { estimatedInputTokens }) => sum + estimatedInputTokens, 0),
      modelCalls: main.length,
      summaryCalls: requests.length - main.length,
      summaryInput: requests.filter(({ purpose }) => purpose === 'compaction').reduce((sum, { estimatedInputTokens }) => sum + estimatedInputTokens, 0),
      compactions: summaries.length,
    },
  }
}

it('replays ten bilingual read turns in three presets and preserves a rebuilt handoff after reopening', async ({ annotate }) => {
  await withCapacityFixture(
    async (fixture) => {
      const { ctx, create, resume, workspace } = fixture
      await populate(fixture)

      // Use the public native compaction engine with headroom sized for this finite fixture model.
      const nativePreset = 'fixture-continuity-native'
      await ctx.agentPresets.register({
        id: nativePreset,
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:capacity-group',
            group: true,
            isolate: { compaction: true, toolResultPruner: true },
            config: [
              { id: 'engine', name: 'cordis:capacity-basic', config: { auto: true, headroomTokens: 400, maxTokens: outputReservation } },
              { id: 'pruner', name: 'cordis:capacity-pruner' },
            ],
          },
          { id: 'contaxis', name: 'cordis:contaxis-preset' },
        ],
      })
      const options = { maxTokens: outputReservation }
      const groups = [nativePreset, capacityPresets.local, capacityPresets.managed]
      const [nativeHandle, localHandle, managedHandle] = await Promise.all(groups.map((group) => create(group, group, options)))
      const native = await replay(fixture, nativeHandle.agent)
      const local = await replay(fixture, localHandle.agent)
      const managed = await replay(fixture, managedHandle.agent)
      const comparison = { native: native.metrics, m2: local.metrics, m3: managed.metrics }
      await annotate(JSON.stringify(comparison), 'request-cost')

      expect(native.metrics.compactions).toBeGreaterThan(0)
      expect(native.metrics.summaryCalls).toBeGreaterThan(0)
      expect(local.metrics.compactions).toBe(0)
      expect(local.metrics.summaryCalls).toBe(0)
      expect(local.events.some(({ type }) => type === 'compaction/prune')).toBe(true)
      expect(local.metrics.peak + outputReservation).toBeGreaterThan(route.contextWindow)
      expect(managed.metrics.compactions).toBeGreaterThanOrEqual(2)
      expect(managed.metrics.summaryCalls).toBe(0)
      expect(managed.metrics.peak + outputReservation).toBeLessThanOrEqual(route.contextWindow)
      expect(managed.metrics.last).toBeLessThan(local.metrics.last)
      expect(managed.metrics.total).toBeLessThan(local.metrics.total)

      const { session } = managedHandle.agent
      const original = firstRead(managed.events)
      const visible = managed.checkpoints.filter(({ seq }) => session.surface.nodes.includes(seq))
      expect(visible).not.toHaveLength(0)
      expect(
        managed.checkpoints.some(({ sourceEventSeqs }) => sourceEventSeqs?.some((seq) => managed.checkpoints.some((earlier) => earlier.seq === seq)))
      ).toBe(true)
      expect(session.surface.nodes).not.toContain(original.seq)
      const combined = JSON.stringify(managed.messages)
      expect(combined).toContain(latest)
      expect(combined).toContain(requirement)
      const handoffText = managed.messages
        .filter(({ source }) => source?.kind === 'compact-checkpoint')
        .flatMap(({ content }) => content)
        .filter((block) => block.type === 'text')
        .map(({ text }) => text)
        .join('\n')
      expect(handoffText.split('\n').find((line) => line.includes(misspelled.split('"')[1]))).toContain('revision target unverified')
      const records = managed.summaries.map(({ data }) => parseHandoffManifest(data.rawOutput))
      const userEvent = (text: string) =>
        managed.events.find(
          (event) =>
            event.type === 'user/message' &&
            event.data.source.kind === 'user' &&
            event.data.content.some((block) => block.type === 'text' && block.text === text)
        )
      const oldSource = userEvent(initial)?.seq
      const newSource = userEvent(corrected)?.seq
      assert.ok(oldSource !== undefined && newSource !== undefined)
      const liveRecords = await Promise.all(
        visible.map(async ({ seq }) => parseHandoffManifest((await readCompactionAdoption(session, seq))?.summary.data.rawOutput))
      )
      const oldQuote = handoffText.split('\n').find((line) => line.startsWith('User #' + oldSource + '/0'))
      // A rebuilt handoff can omit the obsolete quote, but its live recipe must
      // still identify both sources and must never describe the old quote as current.
      if (oldQuote) expect(oldQuote).toContain('superseded by #' + newSource + '/0')
      expect(liveRecords.some((record) => record?.sources.some(({ seq }) => seq === oldSource))).toBe(true)
      expect(liveRecords.flatMap((record) => record?.revisions ?? [])).toContainEqual(
        expect.objectContaining({
          previous: expect.objectContaining({ seq: oldSource }),
          current: expect.objectContaining({ seq: newSource }),
        })
      )
      expect(records.flatMap((record) => record?.revisions ?? []).some(({ current }) => current.seq === userEvent(misspelled)?.seq)).toBe(false)

      const startView = read(ctx, session).snapshot
      const evidence = await Promise.all(visible.map(({ seq }) => extractEvidence(session, [seq])))
      const source = evidence.flatMap((group) => group ?? []).find(({ seq }) => seq === original.seq)
      assert.ok(source)
      const startOffset = source.text.indexOf(historicalLine)
      assert.ok(startOffset >= 0)
      const start = Array.from(source.text.slice(0, startOffset)).length
      const reference = { session: startView.key, span: { seq: source.seq, block: source.block, start, end: start + Array.from(historicalLine).length } }
      await expect(readSessionSourceSpan(session, reference)).resolves.toBe(historicalLine)
      await ctx.sessions.flush(session)
      await managedHandle.dispose()
      await writeFile(join(workspace, filename(0)), 'Hardware module replaced after capture.\r\n')
      const reopened = await resume(session.id, capacityPresets.managed, options)
      const restored = reopened.agent.session
      expect(read(ctx, restored).snapshot).toEqual(startView)
      expect(read(ctx, restored).presented.size).toBe(0)
      expect((await restored.readEvents()).slice(0, managed.events.length)).toEqual(managed.events)
      for (const checkpoint of visible) expect(await readCompactionAdoption(restored, checkpoint.seq)).toBeDefined()
      await expect(readSessionSourceSpan(restored, reference)).resolves.toBe(historicalLine)
      const restoredSources = await Promise.all(visible.map(({ seq }) => extractEvidence(restored, [seq])))
      expect(restoredSources).toEqual(evidence)

      await send(reopened.agent, 'Find the original calibration line that needs review.')
      const locatorRequest = fixture.model.requests.at(-1)
      assert.ok(locatorRequest && locatorRequest.toolNames.includes(historyToolName))
      const checkpointLines = locatorRequest.messages
        .filter(({ source }) => source?.kind === 'compact-checkpoint')
        .flatMap(({ content }) => content)
        .flatMap((block) => (block.type === 'text' ? block.text.split('\n') : []))
      const line = checkpointLines.find((text) => /^Tool #\d+\/\d+ .*line 32 needs review/u.test(text))
      const locator = /^Tool #(\d+)\/(\d+) .*line 32 needs review \[(\d+),(\d+)\)/u.exec(line ?? '')
      assert.ok(locator, 'The checkpoint must expose tool event, block, and original range')
      expect(line).not.toContain(historicalLine)
      const [, seq, block, from, end] = locator.map(Number)
      const calls = fixture.model.requests.length
      const callId = 'review-line-recall'
      fixture.model.enqueue(reopened.agent, { outcome: 'tool', tool: { name: historyToolName, callId, arguments: { seq, block, start: from, end } } })
      await send(reopened.agent, 'Retrieve the line using the checkpoint address.')
      expect(fixture.model.requests).toHaveLength(calls + 2)
      expect(fixture.model.requests.at(-1)?.messages).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          toolCallId: callId,
          isError: false,
          content: expect.arrayContaining([{ type: 'text', text: '32: ' + historicalLine }]),
        })
      )
    },
    { engine: ContaxisEngine, preset }
  )
}, 30_000)
