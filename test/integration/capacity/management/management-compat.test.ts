import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { readFileThroughAgent, readFixtureLines } from '../../../support/read-fixture'

it('keeps the M1 command surface and leaves M2 as local-only under model pressure', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent: native } = await create('m1-capacity-opt-out', capacityPresets.native)
    const { agent: local } = await create('m2-capacity-opt-out', capacityPresets.local)
    const names = (agent: typeof local) => ctx.commands.list(agent).map(({ name }) => name)
    expect(names(native)).toEqual(expect.arrayContaining(['ctx', 'probe']))
    expect(names(native)).not.toContain('recall')
    expect(names(local)).toEqual(expect.arrayContaining(['ctx', 'probe', 'recall', 'compact']))
    expect(ctx.commands.find(local, 'recall')?.input?.hint).toBe('#event block [start,end)')
    const compact = await ctx.commands.execute(local, '/compact', [], new AbortController().signal)
    expect(compact?.result).toMatchObject({ kind: 'success', text: 'No compactable history yet.' })

    const file = 'review-record.txt'
    await writeFile(join(workspace, file), readFixtureLines.join('\r\n') + '\r\n')
    await readFileThroughAgent(model, local, { file_path: file })
    const first = (await local.session.readEvents()).find((event) => event.type === 'tool/result')
    expect(first).toBeDefined()
    await expect.poll(() => first && read(ctx, local.session).presented.get(first.seq)?.complete).toBe(true)
    await readFileThroughAgent(model, local, { file_path: file })
    const window = 512
    model.setRoute('fixture', { contextWindow: window })
    await send(local, 'Continue reviewing the records')

    expect(model.requests).toHaveLength(5)
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
    expect(model.requests.at(-1)?.estimatedInputTokens).toBeGreaterThan(window)
    const events = await local.session.readEvents()
    expect(events.filter(({ type }) => type === 'compaction/prune')).toHaveLength(1)
    expect(events.some(({ type }) => type === 'compaction/start' || type === 'compaction/summary')).toBe(false)
  })
})
