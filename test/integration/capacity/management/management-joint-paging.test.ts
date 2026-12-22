import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { readToolReplacement } from '../../../../src/dsh/local/tool-replacement'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent } from '../../../support/read-fixture'

const composition = { engine: ContaxisEngine, preset }
const failure = 'ERROR at the north entrance'
const window = 3800
const filler = 'Sensor readout captured by the morning shift while checking the access card reader and reviewing yesterday’s facilities log.'
const files = [
  { name: 'old-ramp.txt', marker: 'test=ramp; status=pass', row: 24, rows: 77 },
  { name: 'current-lobby.txt', marker: 'test=lobby; status=fail; evidence=LOBBY-487', row: 42, rows: 89 },
  { name: 'current-desk.txt', marker: 'test=frontdesk; status=fail; evidence=FRONT-370', row: 65, rows: 89 },
]

it.each(['joint', 'protected-history', 'protection-exceeds-window'] as const)(
  'joint history and first-use paging through the managed preset (%s)',
  async (mode) => {
    await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
      for (const { name, marker, row, rows } of files) {
        const content = Array.from({ length: rows }, (_, index) => {
          if (index === row) return marker
          return (
            'Check ' +
            (index + 1) +
            ' — ' +
            (mode === 'protection-exceeds-window' && name !== files[0].name ? 'ERROR ' : '') +
            filler +
            (name === files[0].name ? ' Recorded back at the ramp.' : '')
          )
        })
        await writeFile(join(workspace, name), content.join('\r\n') + '\r\n')
      }
      const { agent } = await create('joint-paging-' + mode, capacityPresets.managed)
      const { session } = agent
      const oldInput =
        mode === 'protected-history' ? 'Please preserve the full original read result verbatim. Read the ramp check.' : 'Read the ramp check for the rehearsal.'
      await readFileThroughAgent(model, agent, { file_path: files[0].name }, oldInput)
      const old = (await session.readEvents()).find((event) => event.type === 'tool/result')
      assert.ok(old)
      await expect.poll(() => read(ctx, session).presented.get(old.seq)?.complete).toBe(true)
      expect((await session.readEvents()).some(({ type }) => type === 'compaction/summary' || type === 'compaction/prune')).toBe(false)

      model.setRoute('combined', { contextWindow: window, maxInputTokens: window })
      agent.model.select({ provider: 'fixture', model: 'combined' })
      model.enqueue(agent, { outcome: 'tool', tools: files.slice(1).map(({ name }) => ({ name: 'read', arguments: { file_path: name } })) })
      const count = model.requests.length
      await send(agent, 'Check the lobby and front desk inspection logs and tell me which doors need repairs.')
      const events = await session.readEvents()
      const requestCosts = JSON.stringify(model.requests.map(({ estimatedInputTokens, outcome }) => ({ estimatedInputTokens, outcome })))
      const summaries = events.filter((event) => event.type === 'compaction/summary')
      const pages = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp !== 'append')
      if (mode !== 'joint') {
        expect(summaries).toHaveLength(0)
        expect(pages, requestCosts).toHaveLength(0)
        expect(events.some(({ type }) => type === 'compaction/start' || type === 'compaction/prune')).toBe(false)
        expect(session.surface.nodes).toContain(old.seq)
        expect(model.requests.at(-1)?.outcome).not.toBe('answer')
        return
      }
      expect(model.requests).toHaveLength(count + 2)
      expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
      expect(model.requests.slice(count).map(({ outcome }) => outcome)).toEqual(['tool', 'answer'])
      expect(model.requests.at(-1)?.estimatedInputTokens).toBeLessThanOrEqual(window)
      expect(summaries, requestCosts).toHaveLength(1)
      expect(summaries[0].data.shadowedSeqs).toContain(old.seq)
      expect(session.surface.nodes).not.toContain(old.seq)
      const originals = events
        .filter((event) => event.type === 'tool/result')
        .filter((event) => event.surfaceOp === 'append')
        .slice(1)
      expect(originals).toHaveLength(2)
      expect(pages).toHaveLength(2)
      expect(events.filter(({ type }) => type === 'compaction/prune')).toHaveLength(2)
      for (const [index, page] of pages.entries()) {
        expect(summaries[0].seq).toBeGreaterThan(originals[index].seq)
        expect(page.seq).toBeGreaterThan(summaries[0].seq)
        expect(summaries[0].data.shadowedSeqs).not.toContain(originals[index].seq)
        const provenance = await readToolReplacement(session, page)
        expect(provenance?.originalSeq).toBe(originals[index].seq)
        expect(page.data.message.content).toContainEqual({ type: 'text', text: expect.stringContaining(files[index + 1].marker) })
        expect(model.requests.at(-1)?.messages.filter(({ id }) => id === page.data.message.id)).toEqual([page.data.message])
      }
    }, composition)
  }
)

it.each(['admission', 'provider'] as const)(
  'explains a protected continuation blocked by %s and clears the notice after a fitting request',
  async (blockedBy) => {
    await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
      const file = 'protected-entrances.txt'
      const original = Array.from({ length: 106 }, (_, index) => (index === 33 ? failure : 'Check ' + (index + 1) + ' — ' + filler)).join('\r\n') + '\r\n'
      await writeFile(join(workspace, file), original)
      const reserved = 256
      const window = 3700
      model.setRoute('low', { contextWindow: blockedBy === 'provider' ? 5200 : window, maxInputTokens: window - reserved })
      const { agent } = await create('protected-window', capacityPresets.managed, { model: 'low', maxTokens: reserved })
      model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: file } } })
      await send(agent, 'Please keep each original result verbatim. Compare the entrances before you draft the handoff.')
      const existing = blockedBy === 'provider' ? ['tool', 'overflow'] : ['tool']
      expect(model.requests.map(({ outcome }) => outcome)).toEqual(existing)
      const events = await agent.session.readEvents()
      const result = events.find((event) => event.type === 'tool/result')
      assert.ok(result?.type === 'tool/result')
      expect(result.surfaceOp).toBe('append')
      expect(agent.session.surface.nodes).toContain(result.seq)
      expect(events.filter((event) => event.type === 'tool/result')).toEqual([result])
      expect(events.some(({ type }) => type === 'compaction/start' || type === 'compaction/prune')).toBe(false)
      const status = () => ctx.commands.execute(agent, '/contaxis status', [], new AbortController().signal)
      const blocked = await status()
      expect(blocked?.result.text).toContain('while required originals must remain visible')
      expect(blocked?.result.text).toContain('Select a larger context window')
      expect(model.requests).toHaveLength(existing.length)

      model.setRoute('wide', { contextWindow: 12000, maxInputTokens: 12000 - reserved })
      agent.model.select({ provider: 'fixture', model: 'wide' })
      await send(agent, 'Continue reviewing the entrances')
      expect(model.requests.map(({ outcome }) => outcome)).toEqual([...existing, 'answer'])
      expect(model.requests.at(-1)?.messages).toContainEqual(result.data.message)
      const recovered = await status()
      expect(recovered?.result.text).toContain('Capacity management ready')
      expect(recovered?.result.text).not.toContain('required originals must remain visible')
    }, composition)
  }
)
