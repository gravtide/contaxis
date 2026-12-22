import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import type { ReadFixture } from '../../support/read-fixture'
import { send } from '../../support/dsh-fixture'
import { read } from '../../support/contaxis-fixture'
import {
  assertExcerpt,
  assertRows,
  body,
  lineSpan,
  occurrences,
  ordinaryTurn,
  originalRead,
  pairedRead,
  paraphrase,
  query,
  record,
  recordFile,
  row,
  toolResults,
} from '../../support/recovery-fixture'

const composition = { engine: ContaxisEngine, preset }
const managed = capacityPresets.managed
const wideWindow = 100_000

async function writeRecord(workspace: string, file = recordFile, version = 0) {
  const path = join(workspace, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, record(version))
}

async function excerpted(fixture: ReadFixture, id: string, presetId: string = managed, file = recordFile) {
  const { model, workspace } = fixture
  await writeRecord(workspace, file)
  const handle = await fixture.create(id, presetId)
  const { agent } = handle
  const source = await originalRead(model, agent, file)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
  const turn = (prompt: string) => ordinaryTurn(model, agent, prompt)
  const reduced = await turn('继续处理。')
  assertExcerpt(reduced.messages, source, file)
  return { ...handle, source, turn, reduced }
}

it('preserves the supplied row and restores only the missing same-source ranges on demand', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, source, turn } = await excerpted(fixture, 'b1-difference')
    let writes = (await toolResults(agent)).length
    const supplied = await turn(query(32))
    assertExcerpt(supplied.messages, source)
    expect(await toolResults(agent)).toHaveLength(writes)

    const first = await turn(query(16))
    assertRows(first.messages, pairedRead(first.messages, source), [16, 32])
    for (const line of [15, 17]) expect(occurrences(first.messages, row(line))).toBe(0)
    expect(await toolResults(agent)).toHaveLength(++writes)

    const repeated = await turn(query(16))
    assertRows(repeated.messages, pairedRead(repeated.messages, source), [16, 32])
    expect(await toolResults(agent)).toHaveLength(writes)

    const widened = await turn(query('15 至 17'))
    assertRows(widened.messages, pairedRead(widened.messages, source), [15, 16, 17, 32])
    expect(occurrences(widened.messages, row(18))).toBe(0)
    expect(await toolResults(agent)).toHaveLength(writes + 1)
  }, composition)
})

it('accepts an independently worded exact request for a relative path', async () => {
  await withCapacityFixture(async (fixture) => {
    const file = 'probe/relay.log'
    const { source, turn } = await excerpted(fixture, 'b1-paraphrase', managed, file)
    const request = await turn(paraphrase(16, file))
    assertRows(request.messages, pairedRead(request.messages, source, file), [16, 32])
    expect(occurrences(request.messages, row(15))).toBe(0)
  }, composition)
})

it('recovers a polite direct question while leaving the same question quoted untouched', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, source, turn } = await excerpted(fixture, 'b1-polite-question')
    const prompt = '请问，' + query(16)
    const before = await toolResults(agent)
    const quoted = await turn('同事问：“' + prompt + '”只改标点。')
    assertExcerpt(quoted.messages, source)
    expect(await toolResults(agent)).toEqual(before)

    const direct = await turn(prompt)
    assertRows(direct.messages, pairedRead(direct.messages, source), [16, 32])
    expect(await toolResults(agent)).toHaveLength(before.length + 1)
  }, composition)
})

it.each([
  '同事问“' + query(16) + '”只改标点。',
  '不要回查旧版，也不要摘录首次读取 record.txt 的第 16 行。',
  '这次只测新版 record.txt 的第 16 行。',
  query(16, 'unknown.txt'),
  query(80),
])('leaves a missing row untouched for %s', async (prompt) => {
  await withCapacityFixture(async (fixture) => {
    const { agent, source, turn } = await excerpted(fixture, 'b1-no-trigger')
    const before = await toolResults(agent)
    assertExcerpt((await turn(prompt)).messages, source)
    expect(await toolResults(agent)).toEqual(before)
  }, composition)
})

it('leaves the gap untouched with local management alone', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent, source, turn } = await excerpted(fixture, 'b1-unmanaged', capacityPresets.local)
    const before = await toolResults(agent)
    assertExcerpt((await turn(query(16))).messages, source)
    expect(await toolResults(agent)).toEqual(before)
  }, composition)
})

it('keeps an existing excerpt read-only when resuming under the M1 composition', async () => {
  await withCapacityFixture(async (fixture) => {
    const { model, resume } = fixture
    const { agent, source, dispose } = await excerpted(fixture, 'b1-read-only', capacityPresets.local)
    const before = await toolResults(agent)
    const id = agent.id
    await dispose()
    const reopened = await resume(id, capacityPresets.native)
    const request = await ordinaryTurn(model, reopened.agent, query(16))
    assertExcerpt(request.messages, source)
    expect(await toolResults(reopened.agent)).toEqual(before)
  }, composition)
})

it.each([
  ['east/record.txt', 'east/record.txt'],
  [recordFile, './record.txt'],
])('leaves same-name reads ambiguous until %s is identified by %s', async (firstFile, requestedPath) => {
  await withCapacityFixture(async (fixture) => {
    const { model, workspace } = fixture
    const otherFile = 'west/record.txt'
    const { agent, source, turn } = await excerpted(fixture, 'b1-basename', managed, firstFile)
    await writeRecord(workspace, otherFile, 9000)
    const other = await originalRead(model, agent, otherFile)
    const reduced = await turn('继续核对两份日志。')
    assertExcerpt(reduced.messages, source, firstFile)
    assertExcerpt(reduced.messages, other, otherFile, 9000)
    const before = await toolResults(agent)

    const ambiguous = await turn(query(16))
    assertExcerpt(ambiguous.messages, source, firstFile)
    assertExcerpt(ambiguous.messages, other, otherFile, 9000)
    expect(await toolResults(agent)).toEqual(before)

    const request = await turn(query(16, requestedPath))
    assertRows(request.messages, pairedRead(request.messages, source, firstFile), [16, 32])
    assertExcerpt(request.messages, other, otherFile, 9000)
  }, composition)
})

it('reads the original version even when a newer read already includes its line 16', async () => {
  await withCapacityFixture(async (fixture) => {
    const { model, workspace } = fixture
    const { agent, source, turn } = await excerpted(fixture, 'b1-versions')
    await writeRecord(workspace, recordFile, 9000)
    const newer = await originalRead(model, agent)
    const newestView = model.requests.at(-1)!
    assertRows(newestView.messages, pairedRead(newestView.messages, newer), [16], 9000)
    expect(occurrences(newestView.messages, row(16))).toBe(0)

    const request = await turn(query(16))
    assertRows(request.messages, pairedRead(request.messages, source), [16, 32])
    expect(body(pairedRead(request.messages, newer))).not.toContain(row(16))
  }, composition)
})

it('applies overlapping targets and a second source in the same request', async () => {
  await withCapacityFixture(async (fixture) => {
    const { model, workspace } = fixture
    const firstFile = 'main/record.txt'
    const { agent, source, turn } = await excerpted(fixture, 'b1-multiple-targets', managed, firstFile)
    const secondFile = 'annex/record.txt'
    await writeRecord(workspace, secondFile, 9000)
    const second = await originalRead(model, agent, secondFile)
    const reduced = await turn('继续核对两份日志。')
    assertExcerpt(reduced.messages, source, firstFile)
    assertExcerpt(reduced.messages, second, secondFile, 9000)
    const writes = (await toolResults(agent)).length
    const prompt = [query(16, './' + firstFile), query('15 至 17', './' + firstFile), query(16, secondFile)].join('\n')

    const request = await turn(prompt)
    assertRows(request.messages, pairedRead(request.messages, source, firstFile), [15, 16, 17, 32])
    assertRows(request.messages, pairedRead(request.messages, second, secondFile), [16, 32], 9000)
    expect(occurrences(request.messages, row(18))).toBe(0)
    expect(occurrences(request.messages, row(15, 9000))).toBe(0)
    expect(await toolResults(agent)).toHaveLength(writes + 2)
  }, composition)
})

it('unions manual recall and automatic coverage on their original tool pair', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, source, turn } = await excerpted(fixture, 'b1-manual-overlap')
    const { start, end } = lineSpan(source, 16)
    const count = model.requests.length
    const accepted = await ctx.commands.execute(agent, '/contaxis recall #' + source.seq + ' 0 [' + start + ',' + end + ')', [], new AbortController().signal)
    expect(accepted?.result).toMatchObject({ kind: 'success', text: expect.stringContaining('Queued recall') })
    expect(model.requests).toHaveLength(count)

    const request = await turn(query('15 至 17'))
    assertRows(request.messages, pairedRead(request.messages, source), [15, 16, 17, 32])
    expect(occurrences(request.messages, row(18))).toBe(0)
    const again = await ctx.commands.execute(agent, '/contaxis recall #' + source.seq + ' 0 [' + start + ',' + end + ')', [], new AbortController().signal)
    expect(again?.result).toMatchObject({ kind: 'success', text: expect.stringContaining('Already visible') })
  }, composition)
})

it('defers an unaffordable excerpt, sends the base input and retries after the window expands', async () => {
  await withCapacityFixture(async (fixture) => {
    const { model } = fixture
    const { agent, source, turn, reduced } = await excerpted(fixture, 'b1-budget')
    const window = reduced.estimatedInputTokens + 120
    const prompt = query('4 至 27')
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const before = await toolResults(agent)
    for (const attempt of [1, 2]) {
      const limited = await turn(prompt)
      expect(limited.estimatedInputTokens, 'attempt ' + attempt).toBeLessThanOrEqual(window)
      assertExcerpt(limited.messages, source)
      expect(await toolResults(agent)).toEqual(before)
    }
    expect((await agent.session.readEvents()).some(({ type }) => type === 'compaction/summary')).toBe(false)

    model.setRoute('fixture', { contextWindow: wideWindow })
    const delivered = await turn(prompt)
    assertRows(
      delivered.messages,
      pairedRead(delivered.messages, source),
      Array.from({ length: 24 }, (_, index) => index + 4)
    )
    expect(delivered.estimatedInputTokens).toBeGreaterThan(window)
  }, composition)
})

it.each([16, 32])('keeps the original read pair for line %i while capacity management compacts earlier history', async (line) => {
  await withCapacityFixture(async ({ ctx, model, create, workspace }) => {
    const archive = 'archive.txt'
    await writeFile(
      join(workspace, archive),
      Array.from(
        { length: 64 },
        (_, index) =>
          'Archive observation ' + index + ' about inventory, transport and floor layout. Archived materials are unrelated to the current operations log.'
      ).join('\n') + '\n'
    )
    await writeRecord(workspace)
    const { agent } = await create('b1-pressure-' + line, managed)
    const unrelated = await originalRead(model, agent, archive)
    const source = await originalRead(model, agent)
    const reduced = await ordinaryTurn(model, agent, '继续处理。')
    assertExcerpt(reduced.messages, source)
    const removable = ctx.tokenMeter.estimateMessage(unrelated.data.message)
    const window = reduced.estimatedInputTokens - Math.ceil(removable / 5)
    expect(window).toBeGreaterThan(0)
    const start = agent.session.seq
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })

    const request = await ordinaryTurn(model, agent, query(line))
    expect(request.estimatedInputTokens).toBeLessThanOrEqual(window)
    const checkpoint = (await agent.session.readEvents(start)).find((event) => event.type === 'compaction/summary')
    assert.ok(checkpoint, 'Hard pressure must adopt an unrelated checkpoint')
    expect(checkpoint.data.shadowedSeqs).toContain(unrelated.seq)
    expect(request.messages.some(({ id }) => id === unrelated.data.message.id)).toBe(false)
    assertRows(request.messages, pairedRead(request.messages, source), line === 16 ? [16, 32] : [32])
  }, composition)
})

it('retries a cancelled send without falsely presenting or duplicating the original row', async () => {
  await withCapacityFixture(async (fixture) => {
    const { ctx, model } = fixture
    const { agent, source, turn } = await excerpted(fixture, 'b1-cancel')
    const prompt = query(16)
    const count = model.requests.length
    const stop = ctx.on(
      'agent/request',
      async ({ agent: subject }, next) => {
        const result = await next()
        if (subject === agent) agent.cancel({ kind: 'user' })
        return result
      },
      { prepend: true }
    )
    try {
      await send(agent, prompt)
    } finally {
      stop()
    }
    expect(model.requests).toHaveLength(count)
    agent.inbox.clear()
    const atCancellation = (await toolResults(agent)).filter((event) => event.data.message.id === source.data.message.id)
    const landed = atCancellation.at(-1)
    assert.ok(landed)
    const retained = occurrences([landed.data.message], row(16)) === 1
    if (retained) expect(ctx.contaxisHost.read(agent.session).presented.has(landed.seq)).toBe(false)

    const retried = await turn(prompt)
    assertRows(retried.messages, pairedRead(retried.messages, source), [16, 32])
    const results = (await toolResults(agent)).filter((event) => event.data.message.id === source.data.message.id)
    expect(results).toHaveLength(atCancellation.length + (retained ? 0 : 1))
    const output = results.at(-1)
    assert.ok(output)
    await expect.poll(() => ctx.contaxisHost.read(agent.session).presented.has(output.seq)).toBe(true)
  }, composition)
})

it('reuses retained coverage after reopening and reads an adjacent gap from the immutable original', async () => {
  await withCapacityFixture(async (fixture) => {
    const { model, resume, workspace } = fixture
    const { agent, source, turn, dispose } = await excerpted(fixture, 'b1-reopen')
    const first = await turn(query(16))
    assertRows(first.messages, pairedRead(first.messages, source), [16, 32])
    const id = agent.id
    const before = (await toolResults(agent)).length
    await dispose()
    await writeRecord(workspace, recordFile, 9000)

    const reopened = await resume(id, managed)
    const repeated = await ordinaryTurn(model, reopened.agent, query(16))
    assertRows(repeated.messages, pairedRead(repeated.messages, source), [16, 32])
    expect(await toolResults(reopened.agent)).toHaveLength(before)
    const expanded = await ordinaryTurn(model, reopened.agent, query(18))
    assertRows(expanded.messages, pairedRead(expanded.messages, source), [16, 18, 32])
    expect(occurrences(expanded.messages, row(18, 9000))).toBe(0)
  }, composition)
})
