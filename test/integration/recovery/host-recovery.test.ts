import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import Engine from '../../../src/dsh/engine/engine'
import * as preset from '../../../src/dsh/preset'
import { readToolReplacement } from '../../../src/dsh/local/tool-replacement'
import { capacityPresets, withCapacityFixture } from '../../support/capacity-fixture'
import { read } from '../../support/contaxis-fixture'
import { send } from '../../support/dsh-fixture'
import { readFileThroughAgent } from '../../support/read-fixture'

const modules = { engine: Engine, preset }
const file = 'record.txt'
const query = (line: number, path = file) => '首次读取 ' + path + ' 的第 ' + line + ' 行原文是什么？'
const lines = Array.from({ length: 64 }, (_, index) => 'log ' + String(index + 1).padStart(4, '0') + (index === 31 ? ' result FAIL' : ' status idle'))
const payload = lines.join('\r\n') + '\r\n'
const row = (line: number) => String(line) + ': ' + lines[line - 1]
const body = (message: { content: readonly { type: string; text?: string }[] }) => message.content.flatMap((block) => block.text ?? []).join('')

async function results(agent: Agent) {
  return (await agent.session.readEvents()).filter((event) => event.type === 'tool/result')
}

it('recovers the missing original range after a cold reopen and reuses already covered rows', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const handle = await create('host-cold-recovery', capacityPresets.managed)
    const { agent } = handle
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue reviewing the record.')
    const [, excerpt] = await results(agent)
    assert.ok(excerpt)
    expect(body(excerpt.data.message)).not.toContain(row(16))
    expect(body(excerpt.data.message)).toContain(row(32))
    const id = agent.id
    await handle.dispose()

    await writeFile(join(workspace, file), 'The file now contains only a new version.')
    const { agent: reopened } = await resume(id, capacityPresets.managed)
    await send(reopened, query(32))
    expect(await results(reopened)).toHaveLength(2)

    const cursor = reopened.session.seq
    await send(reopened, query(16))
    const logged = await reopened.session.readEvents(cursor)
    const replacement = logged.find((event) => event.type === 'tool/result' && event.surfaceOp !== 'append')
    assert.ok(replacement?.type === 'tool/result')
    const admitted = logged.find((event) => event.type === 'user/message' && body(event.data) === query(16))
    assert.ok(admitted)
    expect(replacement.seq).toBeLessThan(admitted.seq)
    expect(await readToolReplacement(reopened.session, replacement)).toMatchObject({ originalSeq: original.seq })
    expect(replacement.data.message.id).toBe(original.data.message.id)
    expect(replacement.data.message.toolCallId).toBe(original.data.message.toolCallId)
    const delivered = model.requests.at(-1)?.messages.find((message) => message.id === original.data.message.id)
    assert.ok(delivered)
    expect(body(delivered).split(row(16))).toHaveLength(2)
    expect(body(delivered)).toContain(row(32))
    expect(body(delivered)).not.toContain('new version')
    await expect.poll(() => read(ctx, reopened.session).presented.has(replacement.seq)).toBe(true)

    await send(reopened, query(16))
    expect(await results(reopened)).toHaveLength(3)
    expect(model.requests.every(({ purpose }) => purpose === undefined)).toBe(true)
  }, modules)
})

it.each(['failed', 'truncated'] as const)('never substitutes a later successful read after a %s first call', async (first) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('host-first-' + first, capacityPresets.managed)
    if (first === 'truncated') await writeFile(join(workspace, file), payload)
    await readFileThroughAgent(model, agent, { file_path: file, ...(first === 'truncated' && { limit: 5 }) })
    const [early] = await results(agent)
    expect(early.data.message.isError).toBe(first === 'failed')
    expect(body(early.data.message)).not.toContain(row(16))

    await writeFile(join(workspace, file), payload)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [, later] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(later.seq)?.complete).toBe(true)
    await send(agent, 'Continue reviewing the record.')
    const [, , excerpt] = await results(agent)
    assert.ok(excerpt)
    expect(body(excerpt.data.message)).not.toContain(row(16))

    await send(agent, query(16))
    expect(await results(agent)).toHaveLength(3)
    expect(
      model.requests
        .at(-1)
        ?.messages.filter((message) => message.role === 'tool')
        .map(body)
        .join('\n')
    ).not.toContain(row(16))
  }, modules)
})

it('leaves a same-name source ambiguous until the user supplies its directory', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('host-ambiguous-first-read', capacityPresets.managed)
    await mkdir(join(workspace, 'east'))
    await mkdir(join(workspace, 'west'))
    await writeFile(join(workspace, 'east', file), payload.replaceAll('log 00', 'log 10'))
    await writeFile(join(workspace, 'west', file), payload.replaceAll('log 00', 'log 20'))
    for (const directory of ['east', 'west']) {
      await readFileThroughAgent(model, agent, { file_path: directory + '/' + file })
      const result = (await results(agent)).at(-1)
      assert.ok(result)
      await expect.poll(() => read(ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
      await send(agent, 'Continue the review.')
    }
    const before = await results(agent)
    await send(agent, query(16))
    expect(await results(agent)).toHaveLength(before.length)
    const inspected = await ctx.commands.execute(agent, '/contaxis inspect', [], new AbortController().signal)
    expect(inspected?.result.text).toContain('More than one source path matches.')
    await send(agent, query(16, 'west/record.txt'))
    const recovered = (await results(agent)).at(-1)
    assert.ok(recovered)
    expect(recovered.seq).toBeGreaterThan(before.at(-1)!.seq)
    expect(body(recovered.data.message)).toContain(row(16).replace('0016', '2016'))
    expect(body(recovered.data.message)).not.toContain(row(16).replace('0016', '1016'))
  }, modules)
})

it('uses the final request controls and resumes after an applicable request prepend is removed', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('host-recovery-request-order', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue.')
    const before = await results(agent)
    expect(body(before.at(-1)!.data.message)).not.toContain(row(16))

    const off = ctx.on(
      'agent/request',
      async ({ agent: subject }, next) => {
        const config = await next()
        if (subject === agent) return { ...config, maxTokens: 99_900 }
        return config
      },
      { prepend: true }
    )
    try {
      await send(agent, query(16))
      expect(model.requests.at(-1)?.maxTokens).toBe(99_900)
      expect(await results(agent)).toHaveLength(before.length)
    } finally {
      off()
    }

    // An outside listener still receives its message replacement with the same ID.
    const rewrite = ctx.on(
      'agent/pre-step',
      async ({ agent: subject }, next) => {
        const step = await next()
        if (subject !== agent || step.kind !== 'enter') return step
        const substitute = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '只处理新版。' }] })
        return { ...step, messages: step.messages.map((message) => (body(message) === query(16) ? { ...message, content: substitute.content } : message)) }
      },
      { prepend: true }
    )
    await send(agent, query(16))
    rewrite()
    expect(model.requests.at(-1)?.messages.at(-1)?.content).toEqual([{ type: 'text', text: '只处理新版。' }])
    expect(await results(agent)).toHaveLength(before.length)

    // The high cap was committed by DSH; restore the normal request window.
    const reset = ctx.on('agent/request', async (_, next) => ({ ...(await next()), maxTokens: 1024 }), { prepend: true })
    await send(agent, query(16))
    reset()
    expect(await results(agent)).toHaveLength(before.length + 1)
  }, modules)
})

it.each(['before', 'after'] as const)('accounts for cancellation %s the replacement is adopted', async (when) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('host-recovery-cancel-' + when, capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue.')
    const before = await results(agent)
    expect(body(before.at(-1)!.data.message)).not.toContain(row(16))
    const count = model.requests.length
    const cancel = () => agent.cancel({ kind: 'user' }, { keepInbox: true })
    const off =
      when === 'before'
        ? ctx.on(
            'agent/request',
            async ({ agent: subject }, next) => {
              const config = await next()
              if (subject === agent) cancel()
              return config
            },
            { prepend: true }
          )
        : ctx.on('session/event', (session, event) => {
            if (session === agent.session && event.type === 'tool/result' && event.surfaceOp !== 'append' && body(event.data.message).includes(row(16)))
              cancel()
          })
    const cursor = agent.session.seq
    try {
      await send(agent, query(16))
    } finally {
      off()
    }
    expect(model.requests).toHaveLength(count)
    expect((await agent.session.readEvents(cursor)).some((event) => event.type === 'user/message' && body(event.data) === query(16))).toBe(false)
    const after = await results(agent)
    expect(after).toHaveLength(before.length + Number(when === 'after'))
    if (when === 'after') {
      const adopted = after.at(-1)!
      expect(agent.session.surface.nodes).toContain(adopted.seq)
      expect(read(ctx, agent.session).presented.has(adopted.seq)).toBe(false)
    }

    agent.inbox.clear()
    await send(agent, query(16))
    const recovered = await results(agent)
    expect(recovered).toHaveLength(before.length + 1)
    if (when === 'after') expect(recovered.at(-1)?.seq).toBe(after.at(-1)?.seq)
    await expect.poll(() => read(ctx, agent.session).presented.has(recovered.at(-1)!.seq)).toBe(true)
  }, modules)
})

it('protects an already visible read for this request and resumes local excerpting afterward', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('host-already-covered', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, query(32))
    expect(await results(agent)).toEqual([original])
    expect(model.requests.at(-1)?.messages).toContainEqual(original.data.message)

    await send(agent, 'Continue the review.')
    const [, excerpt] = await results(agent)
    assert.ok(excerpt)
    expect(excerpt.surfaceOp).not.toBe('append')
    expect(body(excerpt.data.message)).toContain(row(32))
    expect(body(excerpt.data.message)).not.toContain(row(16))
  }, modules)
})

it('reports the exact retired gap through inspect without changing the visible request', async () => {
  await withCapacityFixture(async ({ ctx, create, resume, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const handle = await create('host-retired-gap', capacityPresets.managed)
    const { agent } = handle
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    const compact = await ctx.commands.execute(agent, '/contaxis compact', [], new AbortController().signal)
    expect(compact?.result.kind, compact?.result.text).toBe('success')
    expect(agent.session.surface.nodes).not.toContain(original.seq)
    const id = agent.id
    await handle.dispose()
    await writeFile(join(workspace, file), 'A new file version.')
    const { agent: reopened } = await resume(id, capacityPresets.managed)

    const reopenedAt = reopened.session.seq
    const before = await results(reopened)
    await send(reopened, query(16))
    const request = model.requests.at(-1)
    assert.ok(request)
    expect(request.messages.some((message) => body(message).includes(row(16)))).toBe(false)
    expect(await results(reopened)).toEqual(before)
    const originalText = body(original.data.message)
    const offset = originalText.indexOf(row(16))
    const start = Array.from(originalText.slice(0, offset)).length
    const address = '#' + original.seq + ' block 0 [' + start + ',' + (start + Array.from(row(16)).length) + ')'
    const surface = reopened.session.deriveMessages()
    const cursor = reopened.session.seq
    const count = model.requests.length
    const inspected = await ctx.commands.execute(reopened, '/contaxis inspect', [], new AbortController().signal)
    expect(inspected?.result.kind).toBe('success')
    const exactIssue = inspected?.result.text?.split('\n').find((line) => line.startsWith('Recall blocked:'))
    expect(
      exactIssue,
      JSON.stringify({ text: inspected?.result.text, events: (await reopened.session.readEvents(reopenedAt)).map(({ type }) => type) })
    ).toBeDefined()
    expect(exactIssue).toContain('verifies ' + address)
    expect(exactIssue).toContain('Missing from the current tool evidence: ' + address)
    expect(reopened.session.deriveMessages()).toEqual(surface)
    expect(model.requests).toHaveLength(count)
    expect((await reopened.session.readEvents(cursor)).map(({ type }) => type)).toEqual(['command/run', 'command/done'])
  }, modules)
})

it.each(['east/record.txt', 'west/record.txt'])('resolves a qualified request after a failed read of %s', async (failed) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('host-failed-directory', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: failed })
    const [failure] = await results(agent)
    expect(failure.data.message.isError).toBe(true)
    const path = 'west/record.txt'
    await mkdir(join(workspace, 'west'))
    await writeFile(join(workspace, path), payload)
    await readFileThroughAgent(model, agent, { file_path: path })
    const [, original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue the review.')
    expect(body((await results(agent)).at(-1)!.data.message)).not.toContain(row(16))

    await send(agent, query(16, path))
    const actual = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    assert.ok(actual)
    expect(body(actual).includes(row(16))).toBe(failed !== path)
  }, modules)
})

it('pauses while an unofficial read shadows the declared source and resumes after unload', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('host-shadowed-read', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue.')
    const before = await results(agent)
    expect(body(before.at(-1)!.data.message)).not.toContain(row(16))

    const delegated = {
      ...toolFs,
      name: 'fixture-temporarily-shadowed-read',
      apply(scope: Context, config: toolFs.Config) {
        toolFs.apply(scope, config)
      },
    }
    const load = () => agent.ctx.plugin(delegated, { read: true, write: false, edit: false, readImage: false, applyPatch: false })
    const official = ctx.tools.get('read', agent)
    let shadow: ReturnType<typeof load> | undefined
    const off = ctx.on('agent/request', async ({ agent: subject }, next) => {
      const config = await next()
      if (subject === agent && !shadow) await (shadow = load())
      return config
    })
    try {
      await send(agent, query(16))
      expect(ctx.tools.get('read', agent)).not.toBe(official)
      expect(await results(agent)).toHaveLength(before.length)
    } finally {
      off()
      await shadow?.dispose()
    }
    expect(ctx.tools.get('read', agent)).toBe(official)
    await send(agent, query(16))
    expect(await results(agent)).toHaveLength(before.length + 1)
    const actual = model.requests.at(-1)?.messages.find(({ id }) => id === original.data.message.id)
    assert.ok(actual)
    expect(body(actual)).toContain(row(16))
  }, modules)
})

it('reports lookup failures only after exact admission and clears them on the next ordinary turn', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('host-lookup-notices', capacityPresets.managed)
    const inspect = async () => (await ctx.commands.execute(agent, '/contaxis inspect', [], new AbortController().signal))?.result.text
    const off = ctx.on(
      'agent/request',
      async ({ agent: subject }, next) => {
        const result = await next()
        if (subject === agent) agent.cancel({ kind: 'user' })
        return result
      },
      { prepend: true }
    )
    await send(agent, query(16))
    off()
    expect(await inspect()).not.toContain('Automatic read lookup:')
    expect(model.requests).toHaveLength(0)

    await send(agent, query(16))
    expect(await inspect()).toContain('No matching read was found in this session log.')
    await send(agent, '同事问：“' + query(16) + '”')
    expect(await inspect()).not.toContain('Automatic read lookup:')

    await writeFile(join(workspace, file), payload)
    await readFileThroughAgent(model, agent, { file_path: file })
    await send(agent, query(65))
    expect(await inspect()).toContain('The requested lines are outside the first complete read.')
  }, modules)
})

it.each([16, 32])('preserves the source of row %i under pressure while cutting unrelated history', async (line) => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    const { agent } = await create('host-pressure-' + line, capacityPresets.managed)
    const archive = 'archive.txt'
    const unrelated = Array.from({ length: 48 }, (_, index) => ('archive ' + index + ' equipment arrivals and purchase records. ').repeat(2)).join('\n')
    await writeFile(join(workspace, archive), unrelated + '\n')
    await readFileThroughAgent(model, agent, { file_path: archive })
    const [old] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(old.seq)?.complete).toBe(true)
    await writeFile(join(workspace, file), payload)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [, source] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(source.seq)?.complete).toBe(true)
    await send(agent, 'Continue the review.')
    const reduced = model.requests.at(-1)
    assert.ok(reduced)
    const window = reduced.estimatedInputTokens - Math.ceil(ctx.tokenMeter.estimateMessage(old.data.message) / 5)
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })

    const cursor = agent.session.seq
    await send(agent, query(line))
    const checkpoint = (await agent.session.readEvents(cursor)).find((event) => event.type === 'compaction/summary')
    expect(checkpoint?.data.shadowedSeqs).toContain(old.seq)
    const request = model.requests.at(-1)
    expect(request?.outcome).toBe('answer')
    expect(request?.estimatedInputTokens).toBeLessThanOrEqual(window)
    const toolResult = request?.messages.find(({ id }) => id === source.data.message.id)
    assert.ok(toolResult)
    expect(body(toolResult).split(row(line))).toHaveLength(2)
  }, modules)
})

it('budgets the captured declaration even when its registered tool unloads during pre-step', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('host-captured-tool-budget', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [original] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(original.seq)?.complete).toBe(true)
    await send(agent, 'Continue the review.')
    const reduced = model.requests.at(-1)
    assert.ok(reduced)
    const tool = defineTool({
      name: 'fixture_captured_large_tool',
      description: 'This tool checks unrelated operational conditions at the receiving site. '.repeat(45),
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      execute: async () => 'unused',
    })
    const unload = ctx.tools.register(tool)
    const off = ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
      const step = await next()
      if (subject === agent) unload()
      return step
    })
    const config = { provider: 'fixture', model: 'fixture' }
    const extra = estimateToolsTokens({ config, tools: [...(reduced.tools ?? []), tool] }) - estimateToolsTokens({ config, tools: reduced.tools })
    const prompt = '首次读取 record.txt 的第 4 至 27 行原文是什么？'
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })
    const window = reduced.estimatedInputTokens + extra + estimateMessage(message) + 80
    model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
    const requests = model.requests.length
    const before = await results(agent)
    try {
      await send(agent, prompt)
    } finally {
      off()
    }

    expect(model.requests).toHaveLength(requests + 1)
    const request = model.requests.at(-1)
    expect(request?.toolNames).toContain(tool.name)
    expect(request?.outcome).toBe('answer')
    expect(request?.estimatedInputTokens).toBeLessThanOrEqual(window)
    const actual = request?.messages.find(({ id }) => id === original.data.message.id)
    assert.ok(actual)
    expect(body(actual)).not.toContain(row(16))
    expect(await results(agent)).toEqual(before)
  }, modules)
})

it.skipIf(process.platform !== 'win32')('uses the first version for Windows read-path case aliases', async () => {
  await withCapacityFixture(async ({ ctx, create, model, workspace }) => {
    await writeFile(join(workspace, file), payload)
    const { agent } = await create('host-read-case-alias', capacityPresets.managed)
    await readFileThroughAgent(model, agent, { file_path: file })
    const [first] = await results(agent)
    await expect.poll(() => read(ctx, agent.session).presented.get(first.seq)?.complete).toBe(true)
    await send(agent, 'Continue the review.')
    expect(body((await results(agent)).at(-1)!.data.message)).not.toContain(row(16))

    await writeFile(join(workspace, file), payload.replaceAll('log 00', 'log 90'))
    const alias = file.toUpperCase()
    await readFileThroughAgent(model, agent, { file_path: alias })
    const lastRead = (await results(agent)).at(-1)
    expect(lastRead?.data.meta).toMatchObject({ path: (first.data.meta as { path: string }).path })
    await send(agent, query(16, alias))
    const received = model.requests.at(-1)
    const original = received?.messages.find(({ id }) => id === first.data.message.id)
    assert.ok(original)
    expect(body(original)).toContain(row(16))
    expect(body(original)).not.toContain(row(16).replace('0016', '9016'))
  }, modules)
})
