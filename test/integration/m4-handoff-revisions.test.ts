import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseHandoffManifest } from '../../src/compaction/handoff'
import ContaxisEngine, { readCompactionAdoption } from '../../src/dsh/engine'
import { extractEvidence } from '../../src/dsh/evidence'
import * as preset from '../../src/dsh/preset'
import { readSessionSourceSpan, sessionKeyFromHeader } from '../../src/session/session-log'
import { capacityPresets, withCapacityFixture } from '../support/capacity-fixture'
import { read } from '../support/contaxis-fixture'
import { send } from '../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../support/read-fixture'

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
