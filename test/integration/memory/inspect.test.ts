import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../support/read-fixture'
import { withQuestionFixture } from '../../support/question-fixture'

it('shows at most three committed memory ranges and preserves confirmed use across inspections', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const file = 'checks.txt'
      const marker = 'Archived result 🧭 not for display'
      const rows = Array.from({ length: 64 }, (_, index) => (index === 15 ? marker : 'Check ' + (index + 1) + ' remains idle.'))
      await writeFile(join(workspace, file), rows.join('\n'))
      const { agent } = await create('inspect-memory', capacityPresets.managed)
      const input = [16, 24, 32, 40].map((line) => 'Keep line ' + line + ' of the first read of checks.txt verbatim for later comparison.').join('\n')
      await readFileThroughAgent(model, agent, { file_path: file }, input)
      await send(agent, 'I used line 16 of the first read of checks.txt for the comparison.')
      const events = await agent.session.readEvents()
      const original = events.find((event) => event.type === 'tool/result')
      const use = events.find(
        (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text.startsWith('I used'))
      )
      const directive = events.find(
        (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === input)
      )
      assert.ok(original && use && directive)
      const requests = model.requests.length
      const before = structuredClone(read(ctx, agent.session))
      const messages = agent.session.deriveMessages()
      const inspect = () => ctx.commands.execute(agent, '/contaxis inspect', [], new AbortController().signal)
      const first = await inspect()
      const second = await inspect()
      assert.ok(first?.result.kind === 'success' && second?.result.kind === 'success')
      assert.ok(typeof first.result.text === 'string' && typeof second.result.text === 'string')
      const formatting = (text: string) => text.split('\n').filter((line) => line.startsWith('Memory #'))
      const lines = formatting(first.result.text)
      expect(lines).toHaveLength(3)
      expect(lines.every((line) => line.startsWith('Memory #' + original.seq + ' block 0 ['))).toBe(true)
      expect(lines.every((line) => line.includes('keep verbatim (retention #' + directive.seq + ')'))).toBe(true)
      expect(lines.filter((line) => line.includes('used at #'))).toEqual([expect.stringContaining('used at #' + use.seq + '.')])
      expect(second.result.text).toBe(first.result.text)
      expect(first.result.text).not.toContain(marker)
      expect(read(ctx, agent.session)).toEqual(before)
      expect(agent.session.deriveMessages()).toEqual(messages)
      expect(model.requests).toHaveLength(requests)
      const inspectionEvents = (await agent.session.readEvents()).slice(events.length)
      expect(inspectionEvents.map(({ type }) => type)).toEqual(['command/run', 'command/done', 'command/run', 'command/done'])

      const { agent: unmanaged } = await create('inspect-unmanaged', capacityPresets.native)
      const other = await ctx.commands.execute(unmanaged, '/contaxis inspect', [], new AbortController().signal)
      expect(other?.result.kind).toBe('success')
      expect(other?.result.text).not.toContain('Memory #')
    },
    { engine: ContaxisEngine, preset }
  )
})

it('locates verified historical answers and explicit revisions after JSONL reopen without exposing their text', async () => {
  await withQuestionFixture(async ({ ctx, create, resume, questions, model, workspace }) => {
    const handle = await create('inspect-checkpoint', capacityPresets.managed)
    const { agent } = handle
    const prompt = 'Select an archive material.'
    const answer = 'Matte vellum'
    const old = 'For this proof only, use orange labels.'
    const replacement = 'For this proof only, use green labels.'
    const correction = 'Correction: replace my earlier instruction "' + old + '" with "' + replacement + '".'
    const limitation = 'For this rehearsal only, keep the seal intact.'
    const callId = await questions.ask(agent, [{ id: 'material', question: prompt, options: [{ label: answer }] }], {
      answers: [{ id: 'material', selected: [answer] }],
    })
    await send(agent, old)
    await send(agent, correction)
    const file = 'handoff-checks.txt'
    await writeFile(join(workspace, file), readFixtureLines.join('\n') + '\n')
    await readFileThroughAgent(model, agent, { file_path: file }, limitation)
    const log = await agent.session.readEvents()
    const call = log.find((event) => event.type === 'tool/call' && event.data.callId === callId)
    const result = log.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === callId)
    const revision = log.find(
      (event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === correction)
    )
    const limit = log.find((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text === limitation))
    assert.ok(call && result && revision && limit)
    const pad = log.filter((event) => event.type === 'tool/result').at(-1)
    assert.ok(pad)
    await expect.poll(() => read(ctx, agent.session).presented.get(pad.seq)?.complete).toBe(true)
    const compact = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    expect(compact?.result.kind, compact?.result.text).toBe('success')
    expect(agent.session.surface.nodes).not.toContain(result.seq)
    expect(agent.session.surface.nodes).not.toContain(revision.seq)
    await handle.dispose()

    const { agent: reopened } = await resume(agent.id, capacityPresets.managed)
    const requests = model.requests.length
    const before = structuredClone(read(ctx, reopened.session))
    const messages = reopened.session.deriveMessages()
    const inspect = await ctx.commands.execute(reopened, '/contaxis inspect', [], new AbortController().signal)
    assert.ok(inspect?.result.kind === 'success' && typeof inspect.result.text === 'string')
    const lines = inspect.result.text.split('\n').filter((line) => line.startsWith('Memory #'))
    expect(lines).toHaveLength(3)
    expect(lines).toContainEqual(expect.stringContaining('Memory #' + result.seq + ' block 0 ['))
    expect(lines).toContainEqual(expect.stringContaining('recorded question answer (call #' + call.seq + ')'))
    expect(lines).toContainEqual(expect.stringContaining('Memory #' + revision.seq + ' block 0 ['))
    expect(lines).toContainEqual(expect.stringContaining('explicit revision of #'))
    expect(lines).toContainEqual(expect.stringContaining('Memory #' + limit.seq + ' block 0 ['))
    expect(lines).toContainEqual(expect.stringContaining('recorded scope limitation'))
    expect(lines.every((line) => line.includes('(checkpoint #') && line.includes('current applicability unverified'))).toBe(true)
    for (const text of [prompt, answer, old, replacement, limitation]) expect(inspect.result.text).not.toContain(text)
    expect(read(ctx, reopened.session)).toEqual(before)
    expect(reopened.session.deriveMessages()).toEqual(messages)
    expect(model.requests).toHaveLength(requests)
  })
})
