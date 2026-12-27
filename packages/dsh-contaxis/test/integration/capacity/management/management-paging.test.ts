import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import * as preset from '../../../../src/dsh/preset'
import { readToolReplacement } from '../../../../src/dsh/local/tool-replacement'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { send } from '../../../support/dsh-fixture'

const modules = { engine: ContaxisEngine, preset }
const failure = 'ERROR an independent failed verification'

it.each([capacityPresets.managed, capacityPresets.local])(
  'pages the first native read group exactly once only in the capacity preset (%s)',
  async (composition) => {
    await withCapacityFixture(async ({ create, model, workspace }) => {
      const paths = ['compressor.txt', 'pump.txt']
      for (const file of paths) {
        const rows = Array.from({ length: 64 }, (_, index) => (index === 31 ? failure : file + ' row ' + (index + 1) + ' status remains idle '.repeat(8)))
        await writeFile(join(workspace, file), rows.join('\n') + '\n')
      }
      const window = 1600
      model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
      const { agent } = await create('first-group', composition)
      model.enqueue(agent, { outcome: 'tool', tools: paths.map((file_path) => ({ name: 'read', arguments: { file_path } })) })
      await send(agent, 'Read both reports and identify failed checks')

      expect(model.requests).toHaveLength(2)
      expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
      const events = await agent.session.readEvents()
      expect(events.some(({ type }) => type === 'compaction/summary')).toBe(false)
      const originals = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp === 'append')
      const replacements = events.filter((event) => event.type === 'tool/result').filter((event) => event.surfaceOp !== 'append')
      expect(originals).toHaveLength(2)
      if (composition === capacityPresets.local) {
        expect(replacements).toHaveLength(0)
        expect(model.requests[1].outcome).toBe('overflow')
        return
      }
      expect(model.requests[1].outcome).toBe('answer')
      expect(model.requests[1].estimatedInputTokens).toBeLessThanOrEqual(window)
      expect(events.filter(({ type }) => type === 'compaction/prune')).toHaveLength(2)
      expect(replacements).toHaveLength(2)
      for (const [index, replacement] of replacements.entries()) {
        const provenance = await readToolReplacement(agent.session, replacement)
        expect(provenance?.originalSeq).toBe(originals[index].seq)
        const block = replacement.data.message.content[0]
        assert.ok(block?.type === 'text')
        expect(block.text).toContain(failure)
        expect(model.requests[1].messages.filter(({ id }) => id === replacement.data.message.id)).toEqual([replacement.data.message])
      }
    }, modules)
  }
)
