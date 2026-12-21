import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { emptyPreset } from '../support/dsh-fixture'
import { readFileThroughAgent, withReadFixture } from '../support/read-fixture'

it('reads a real file through the native read tool and observes the result', async () => {
  await withReadFixture(async ({ ctx, workspace, create, model, trace }) => {
    await ctx.agentPresets.register({ id: emptyPreset, plugins: [] })
    const filePath = join(workspace, 'evidence.txt')
    await writeFile(filePath, 'alpha\r\nunique 🧭 middle\r\nomega\r\n')
    const { agent } = await create('read', emptyPreset)
    await readFileThroughAgent(model, agent, { file_path: filePath })

    expect(model.requests).toHaveLength(2)
    expect(model.requests[0].toolNames).toContain('read')
    expect(trace.map(({ kind }) => kind)).toEqual(['event', 'observed', 'result', 'event'])
    const observed = trace.find((item) => item.kind === 'observed')
    const result = trace.find((item) => item.kind === 'result')
    assert.ok(observed && result)
    expect(observed.observation.kind).toBe('present')
    expect(observed.actor).toBe(result.execution)
    expect(result.execution.agent).toBe(agent)
    expect(result.result.isError).toBe(false)
    const rows = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
    expect(rows).toHaveLength(1)
    expect(rows[0].data.message.content).toEqual(result.result.content)
    expect(rows[0].data.meta).toEqual(result.result.meta)
    expect(model.requests[1].messages).toContainEqual(rows[0].data.message)
    expect(rows[0].data.message.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('unique 🧭 middle') })
  })
})
