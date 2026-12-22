import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { compileHandoff, parseHandoffManifest, verifyHandoff } from '../../../../src/compaction/handoff'
import ContaxisEngine, { readCompactionAdoption } from '../../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { readSessionSourceSpan, sessionKeyFromHeader } from '../../../../src/session/session-log'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

const initial = 'For rehearsal only, use blue labels.'
const replacement = 'For rehearsal only, use orange labels.'
const first = `更正：把我之前的要求“${initial}”改为“${replacement}”。`
const second = `Correction: replace my earlier instruction "${replacement}" with "${initial}".`
const inputs = [initial, first, second]
const invariant = '保留发布审批；只有演练允许临时打标。'

it.each([0, 1, 2])('settles the same revision chain in live requests and after reopening, with an early cut at %s', async (earlyCut) => {
  await withCapacityFixture(
    async ({ ctx, create, model, resume, workspace }) => {
      const handle = await create('live-revisions-' + earlyCut, capacityPresets.managed)
      const { agent } = handle
      const { session } = agent
      const command = (name: string) => ctx.commands.execute(agent, name, [], new AbortController().signal)
      for (const [index, input] of inputs.entries()) {
        const filename = `review-batch-${index}.txt`
        await writeFile(join(workspace, filename), readFixtureLines.map((line) => `Batch ${index}, ${line}`).join('\n'))
        await readFileThroughAgent(model, agent, { file_path: filename }, input)
        const result = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
        assert.ok(result)
        await expect.poll(() => read(ctx, session).presented.get(result.seq)?.complete).toBe(true)
        if (index === 0) await send(agent, invariant)
        if (index + 1 === earlyCut) expect((await command('/compact'))?.result.kind).toBe('success')
      }

      expect((await command('/contaxis compact'))?.result.kind).toBe('success')
      const log = await session.readEvents()
      const userEvents = inputs.map((text) => {
        const event = log.find(
          (candidate) =>
            candidate.type === 'user/message' &&
            candidate.data.source.kind === 'user' &&
            candidate.data.content.some((block) => block.type === 'text' && block.text === text)
        )
        assert.ok(event)
        return event.seq
      })
      const checkpoint = log
        .filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
        .filter((event) => session.surface.nodes.includes(event.seq))
        .at(-1)
      assert.ok(checkpoint)
      const adoption = await readCompactionAdoption(session, checkpoint.seq)
      const manifest = parseHandoffManifest(adoption?.summary.data.rawOutput)
      assert.ok(manifest?.schema === 'contaxis-handoff/4')
      expect(manifest.revisions.map(({ previous, current }) => [previous.seq, current.seq])).toEqual([
        [userEvents[0], userEvents[1]],
        [userEvents[1], userEvents[2]],
      ])
      expect(manifest.revisions[0].current).toEqual(manifest.revisions[1].previous)
      const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
      await expect(readSessionSourceSpan(session, { session: key, span: manifest.revisions[1].current })).resolves.toBe(initial)
      expect(await extractEvidence(session, [checkpoint.seq])).toBeDefined()

      await ctx.sessions.flush(session)
      await handle.dispose()
      const { agent: reopened } = await resume(session.id, capacityPresets.managed)
      expect(await extractEvidence(reopened.session, [checkpoint.seq])).toBeDefined()
      const marker = 'Continue with the verified rehearsal requirements.'
      await send(reopened, marker)
      const delivered = model.requests.at(-1)
      const body = delivered?.messages
        .filter((message) => message.source?.kind === 'compact-checkpoint')
        .flatMap((message) => message.content)
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n')
      expect(body).toContain(invariant)
      expect(body).toMatch(new RegExp(`User #${userEvents[1]}/0 .*value.*superseded by #${userEvents[2]}/0`, 'u'))
      expect(body).toMatch(new RegExp(`User #${userEvents[2]}/0 .*confirmed value.*${initial}`, 'u'))
      expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    },
    { engine: ContaxisEngine, preset }
  )
})

it.each(['same-id', 'new-id'] as const)('keeps a %s user resubmission traceable through another checkpoint and reopen', async (kind) => {
  await withCapacityFixture(
    async ({ ctx, create, resume, model, workspace }) => {
      const handle = await create('revision-replay-' + kind, capacityPresets.managed)
      const { agent } = handle
      const { session } = agent
      const old = 'Deliver the club newsletter to the parcel shelf.'
      const next = 'Deliver the club newsletter to the staffed desk.'
      const text = (text: string) => ({ type: 'text' as const, text })
      const message = (value: string) => createUserMessage({ source: { kind: 'user' }, content: [text(value)] })
      const first = message(old)
      const update = message(`Correction: replace my earlier instruction "${old}" with "${next}".`)
      const padAndCompact = async (index: number) => {
        const name = `newsletter-archive-${index}.txt`
        await writeFile(join(workspace, name), readFixtureLines.map((item) => `Batch ${index}. ${item}`).join('\n'))
        await readFileThroughAgent(model, agent, { file_path: name })
        const result = (await session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
        assert.ok(result)
        await expect.poll(() => read(ctx, session).presented.get(result.seq)?.complete).toBe(true)
        const command = await ctx.commands.execute(agent, '/contaxis compact', [], new AbortController().signal)
        expect(command?.result.kind, command?.result.text).toBe('success')
      }
      const followup = async (input: ReturnType<typeof message>) => {
        const start = model.requests.length
        agent.followup(input)
        await agent.whenIdle()
        expect(model.requests).toHaveLength(start + 1)
        expect(model.requests.at(-1)?.messages).toContainEqual(input)
      }
      await followup(first)
      await padAndCompact(1)
      await followup(update)
      await padAndCompact(2)
      const replay = kind === 'same-id' ? first : message(old)
      await followup(replay)
      if (kind === 'same-id') await followup(update)
      await padAndCompact(3)
      const log = await session.readEvents()
      const messages = log.filter((event) => event.type === 'user/message')
      const inputEvents = messages.filter((event) => event.data.source.kind === 'user')
      const oldEvent = inputEvents.find((event) => event.data.id === first.id)
      const repeated = inputEvents.filter((event) => event.data.id === replay.id).at(-1)
      const correction = inputEvents.filter((event) => event.data.id === update.id).at(-1)
      assert.ok(oldEvent && repeated && correction && oldEvent.seq < repeated.seq)
      const checkpoint = messages.filter((event) => event.data.source.kind === 'compact-checkpoint').at(-1)
      assert.ok(checkpoint)
      const adoption = await readCompactionAdoption(session, checkpoint.seq)
      const manifest = parseHandoffManifest(adoption?.summary.data.rawOutput)
      assert.ok(manifest?.schema === 'contaxis-handoff/4')
      expect(manifest.sources).toContainEqual(expect.objectContaining({ seq: repeated.seq, role: 'user' }))
      const sources = await extractEvidence(session, [checkpoint.seq])
      assert.ok(sources)
      const history = sources.find(({ seq }) => seq === repeated.seq)
      expect(history?.text).toBe(old)
      if (kind === 'same-id') {
        expect(history).toMatchObject({ userReplay: { kind: 'replay', originalSeq: oldEvent.seq } })
        const summary = adoption?.summary.data.summary[0]
        assert.ok(summary?.type === 'text')
        const tampered = {
          ...manifest,
          sources: manifest.sources.map((source) => (source.seq === repeated.seq ? { ...source, replayOf: oldEvent.seq + 1 } : source)),
        }
        expect(verifyHandoff(summary.text, JSON.stringify(tampered), sources)).toBeUndefined()
      } else expect(history).not.toHaveProperty('userReplay')
      await handle.dispose()
      const { agent: reopened } = await resume(session.id, capacityPresets.managed)
      expect(await extractEvidence(reopened.session, [checkpoint.seq])).toBeDefined()
      await send(reopened, 'Continue with the newsletter.')
      const body =
        model.requests
          .at(-1)
          ?.messages.flatMap((item) =>
            item.source?.kind === 'compact-checkpoint' ? item.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])) : []
          )
          .join('\n') ?? ''
      const line = body.split('\n').find((row) => row.startsWith(`User #${repeated.seq}/0`))
      expect(line).toContain(old)
      expect(body).toMatch(/confirmed value[^\n]*staffed desk/u)
      if (kind === 'same-id') {
        expect(line).toContain(`historical replay of #${oldEvent.seq}/0`)
        const correctionLine = body.split('\n').find((row) => row.startsWith(`User #${correction.seq}/0`))
        expect(correctionLine).toContain('historical replay')
        expect(manifest.revisions).toHaveLength(1)
      } else expect(line).not.toContain('historical replay')
      expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    },
    { engine: ContaxisEngine, preset }
  )
})

it('leaves a reused ID with different full content unverified without blocking its actual admission', async () => {
  await withCapacityFixture(
    async ({ ctx, create, model, workspace }) => {
      const { agent } = await create('conflicting-user-id', capacityPresets.managed)
      const text = (text: string) => ({ type: 'text' as const, text })
      const original = createUserMessage({ source: { kind: 'user' }, content: [text('Keep the inspection open.'), text('Cover the west entrance.')] })
      const changed = { ...original, content: [original.content[0], text('Cover the east entrance.')] }
      agent.followup(original)
      await agent.whenIdle()
      const first = (await agent.session.readEvents()).find((event) => event.type === 'user/message' && event.data.id === original.id)
      assert.ok(first)
      await writeFile(join(workspace, 'conflict-padding.txt'), readFixtureLines.join('\n'))
      await readFileThroughAgent(model, agent, { file_path: 'conflict-padding.txt' })
      const padding = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result').at(-1)
      assert.ok(padding)
      await expect.poll(() => read(ctx, agent.session).presented.get(padding.seq)?.complete).toBe(true)
      expect((await ctx.commands.execute(agent, '/contaxis compact', [], new AbortController().signal))?.result.kind).toBe('success')
      const checkpoint = (await agent.session.readEvents())
        .filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
        .at(-1)
      assert.ok(checkpoint)
      const before = agent.session.seq
      agent.followup(changed)
      await agent.whenIdle()
      const accepted = (await agent.session.readEvents(before)).find((event) => event.type === 'user/message' && event.data.id === original.id)
      assert.ok(accepted)
      expect(model.requests.at(-1)?.messages).toContainEqual(changed)
      const conflict = await extractEvidence(agent.session, [accepted.seq])
      expect(conflict).toHaveLength(2)
      expect(conflict).toEqual(
        expect.arrayContaining(
          changed.content.map(({ text }) =>
            expect.objectContaining({
              text,
              userReplay: { kind: 'conflict', originalSeq: first.seq },
            })
          )
        )
      )
      assert.ok(conflict)
      expect(compileHandoff({ sources: conflict, required: [] })).toBeUndefined()
      expect(await extractEvidence(agent.session, [checkpoint.seq])).toBeDefined()
    },
    { engine: ContaxisEngine, preset }
  )
})
