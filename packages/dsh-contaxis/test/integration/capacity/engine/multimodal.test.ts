import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage, ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { measureCapacityBudget } from '../../../../src/dsh/capacity/capacity-budget'
import ContaxisEngine from '../../../../src/dsh/engine/engine'
import { extractEvidence } from '../../../../src/dsh/engine/evidence'
import * as preset from '../../../../src/dsh/preset'
import { capacityPresets, withCapacityFixture } from '../../../support/capacity-fixture'
import { read } from '../../../support/contaxis-fixture'
import { send } from '../../../support/dsh-fixture'
import { questionTool, withQuestionFixture } from '../../../support/question-fixture'
import { readFileThroughAgent, readFixtureLines, type ReadFixture } from '../../../support/read-fixture'

const modules = { engine: ContaxisEngine, preset }
const outputTokens = 128
const imageAttachment = 'fixture-image' as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

function imageBlocks(text: string): ContentBlock[] {
  return [
    { type: 'text', text },
    { type: 'image', attachment: { attachmentId: imageAttachment, mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
  ]
}

async function recordRead(fixture: ReadFixture, agent: Agent, name: string, prompt: string, lines = 55) {
  const file = name + '.log'
  const rows = Array.from({ length: lines }, (_, row) => `Reading ${row} from ${name}: the recorded diagnostic stayed within the local tolerance.`)
  await writeFile(join(fixture.workspace, file), rows.join('\n'))
  await readFileThroughAgent(fixture.model, agent, { file_path: file }, prompt)
  const result = (await agent.session.readEvents()).filter((event) => event.type === 'tool/result' && event.surfaceOp === 'append').at(-1)
  assert.ok(result?.type === 'tool/result' && !result.data.message.isError)
  await expect.poll(() => read(fixture.ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
  return result
}

async function sendImage(agent: Agent, prompt: string) {
  agent.followup(
    createUserMessage({
      source: { kind: 'user' },
      content: imageBlocks(prompt),
    })
  )
  await agent.whenIdle()
  const events = await agent.session.readEvents()
  const image = events.filter((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'image')).at(-1)
  assert.ok(image?.type === 'user/message')
  return image
}

async function inducePressure(fixture: ReadFixture, agent: Agent, removableTokens: number, prompt: string) {
  const before = fixture.model.requests.at(-1)
  const model = agent.model.current()?.model
  assert.ok(before && model)
  const window = before.estimatedInputTokens - Math.ceil(removableTokens / 4)
  expect(window).toBeGreaterThan(0)
  const start = agent.session.seq
  const requests = fixture.model.requests.length
  try {
    fixture.model.setRoute(model, { contextWindow: window, maxInputTokens: window })
    await send(agent, prompt)
  } finally {
    fixture.model.setRoute(model, { contextWindow: 100_000 })
  }
  return { events: await agent.session.readEvents(start), start, requests, window }
}

async function pressureTwoToolGroups(fixture: ReadFixture, agent: Agent) {
  await writeFile(join(fixture.workspace, 'first.txt'), readFixtureLines.join('\n') + '\n')
  await writeFile(join(fixture.workspace, 'second.txt'), readFixtureLines.slice(0, 30).join('\n') + '\n')
  const firstCall = { name: 'read', arguments: { file_path: 'first.txt' }, callId: 'first-read' }
  const secondCall = { name: 'read', arguments: { file_path: 'second.txt' }, callId: 'second-read' }
  const start = agent.session.seq
  const requests = fixture.model.requests.length
  fixture.model.enqueue(
    agent,
    { outcome: 'tool', tool: firstCall },
    {
      outcome: 'tool',
      tool: secondCall,
      async beforeReply() {
        const measured = fixture.model.requests.at(-1)!.estimatedInputTokens
        const window = measured - 250
        fixture.model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
      },
    }
  )
  try {
    await send(agent, 'Review these two reports independently.')
  } finally {
    fixture.model.setRoute('fixture', { contextWindow: 100_000 })
  }
  const events = await agent.session.readEvents(start)
  const first = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === firstCall.callId)
  const second = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === secondCall.callId)
  return { events, requests, first, second }
}

function retainedInOrder(nodes: readonly number[], expected: readonly number[]) {
  const positions = expected.map((seq) => nodes.indexOf(seq as never))
  expect(positions.every((index) => index >= 0)).toBe(true)
  expect([...positions].sort((left, right) => left - right)).toEqual(positions)
}

it('keeps an image-bearing first turn in place and compacts a later closed turn under automatic pressure', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const meter = fixture.ctx.tokenMeter
    const before = [...agent.session.surface.nodes]
    const imageBlocks = structuredClone(image.data.content)
    const { events, requests } = await inducePressure(fixture, agent, meter.estimateMessage(east.data.message), 'Continue after the image.')
    const adoption = events.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption, 'automatic pressure should select the independent closed turn')
    expect(adoption.data.shadowedSeqs).toContain(east.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(image.seq)
    const nodes = [...agent.session.surface.nodes]
    expect(nodes).not.toEqual(before)
    expect(nodes).toContain(image.seq)
    retainedInOrder(nodes, [...agent.session.surface.systemNodes.map(({ seq }) => seq), image.seq])
    const kept = (await agent.session.readEvents()).find((event) => event.seq === image.seq)
    assert.ok(kept?.type === 'user/message')
    expect(kept.data.content).toEqual(imageBlocks)
    expect(fixture.model.requests).toHaveLength(requests + 1)
    const delivered = fixture.model.requests.at(-1)
    expect(delivered).toMatchObject({ outcome: 'answer', purpose: undefined })
    expect(delivered?.messages).toContainEqual(kept.data)
    expect(delivered?.messages).not.toContainEqual(east.data.message)
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    const verified = await extractEvidence(agent.session, [checkpoint.seq])
    expect(verified?.some(({ role, seq }) => role === 'tool' && seq === east.seq)).toBe(true)
  }, modules)
})

it('keeps an instruction and the image-bearing correction that replaces it outside the automatic cut', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-correction', capacityPresets.managed, { maxTokens: outputTokens })
    const instruction =
      'Summarize every release note in two short lines, name the affected component first, keep the wording plain, and list the verification command at the end of the summary without extra commentary.'
    const north = await recordRead(fixture, agent, 'north', instruction, 55)
    const events = await agent.session.readEvents()
    const earlier = events.find(
      (event) =>
        event.type === 'user/message' &&
        event.data.source.kind === 'user' &&
        event.data.content.some((block) => block.type === 'text' && block.text === instruction)
    )
    assert.ok(earlier?.type === 'user/message')
    const image = await sendImage(
      agent,
      `Correction: replace my earlier instruction "${instruction}" with "${instruction.replace('two short lines', 'three short lines')}"`
    )
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const meter = fixture.ctx.tokenMeter
    const { events: after } = await inducePressure(fixture, agent, meter.estimateMessage(east.data.message), 'Continue after the correction.')
    const adoption = after.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption, 'automatic pressure should select only the independent closed turn')
    expect(adoption.data.shadowedSeqs).toContain(east.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(earlier.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(north.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(image.seq)
    const nodes = [...agent.session.surface.nodes]
    retainedInOrder(nodes, [earlier.seq, image.seq])
  }, modules)
})

function sizedPrompt(meter: ReadFixture['ctx']['tokenMeter'], target: number) {
  const text = (count: number) => 'Continue the review under these additional constraints. '.repeat(count).trim()
  const tokens = (count: number) => meter.estimateMessage(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: text(count) }] }))
  let low = 1
  let high = Math.max(2, target)
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (tokens(mid) < target) low = mid + 1
    else high = mid
  }
  return text(low)
}

it('keeps an image-bearing message in place and selects a later closed turn under normal pressure', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal-normal', capacityPresets.managed, { maxTokens: outputTokens })
    const meter = fixture.ctx.tokenMeter
    await send(agent, 'Warm the meter.')
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 180)
    const idle = (await measureCapacityBudget({ agent, signal: new AbortController().signal, admitted: [] }))!
    const model = agent.model.current()
    assert.ok(model)
    const budgetTarget = idle.U + 900
    const window = idle.route.window - idle.B + budgetTarget
    const route = model.model
    fixture.model.setRoute(route, { contextWindow: window, maxInputTokens: window })
    await send(agent, 'Alpha status line.')
    await send(agent, 'Beta status line.')
    await recordRead(fixture, agent, 'tiny', 'Review the tiny runner.', 14)
    expect((await agent.session.readEvents()).filter((event) => event.type === 'compaction/summary')).toEqual([])
    const settled = (await measureCapacityBudget({ agent, signal: new AbortController().signal, admitted: [] }))!
    const prompt = sizedPrompt(meter, budgetTarget - 30 - settled.U)
    const requests = fixture.model.requests.length
    const pressure: { U: number; B: number }[] = []
    fixture.ctx.on(
      'agent/pre-step',
      async (input, next) => {
        const decision = await next()
        if (input.agent !== agent || decision.kind !== 'enter') return decision
        const budget = await measureCapacityBudget({
          agent,
          signal: input.signal,
          admitted: decision.messages,
          target: input.modelSelection,
          systemRebuildTokens: 0,
        })
        if (budget) pressure.push({ U: budget.U, B: budget.B })
        return decision
      },
      { prepend: true }
    )
    await send(agent, prompt)
    expect(pressure).toHaveLength(1)
    expect(pressure[0].U).toBeLessThanOrEqual(pressure[0].B)
    const adoption = (await agent.session.readEvents()).find((event) => event.type === 'compaction/summary')
    assert.ok(adoption?.type === 'compaction/summary', 'normal pressure should select the independent closed turn')
    expect(adoption.data.shadowedSeqs).toContain(east.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(image.seq)
    const nodes = [...agent.session.surface.nodes]
    retainedInOrder(nodes, [image.seq])
    expect(fixture.model.requests).toHaveLength(requests + 1)
    const delivered = fixture.model.requests.at(-1)
    expect(delivered?.messages).not.toContainEqual(east.data.message)
    expect(delivered?.messages.some((message) => message.content.some((block) => block.type === 'image'))).toBe(true)
  }, modules)
})

it('recovers a provider overflow with an image-bearing message kept in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal-overflow', capacityPresets.managed)
    const { session } = agent
    const file = 'review.txt'
    await writeFile(join(fixture.workspace, file), readFixtureLines.join('\n') + '\n')
    const image = await sendImage(agent, 'An image of the sample paper.')
    await readFileThroughAgent(fixture.model, agent, { file_path: file }, 'Review the earlier report')
    const original = (await session.readEvents()).find((event) => event.type === 'tool/result')
    assert.ok(original?.type === 'tool/result')
    await expect.poll(() => read(fixture.ctx, session).presented.get(original.seq)?.complete).toBe(true)
    const limit = Math.max(...fixture.model.requests.map(({ estimatedInputTokens }) => estimatedInputTokens)) + 80
    fixture.model.setRoute('fixture', { contextWindow: 100_000, maxInputTokens: limit })
    const input = 'Continue the review under these additional constraints. '.repeat(44)
    const requests = fixture.model.requests.length
    await send(agent, input)
    expect(fixture.model.requests.slice(requests).map(({ outcome }) => outcome)).toEqual(['overflow', 'answer'])
    const attempted = fixture.model.requests.at(-1)
    expect(attempted?.outcome).toBe('answer')
    expect(attempted?.estimatedInputTokens).toBeLessThanOrEqual(limit)
    const events = await session.readEvents()
    expect(events.filter((event) => event.type === 'compaction/summary')).toHaveLength(1)
    const summary = events.find((event) => event.type === 'compaction/summary')
    assert.ok(summary?.type === 'compaction/summary')
    expect(summary.data.shadowedSeqs).toContain(original.seq)
    expect(summary.data.shadowedSeqs).not.toContain(image.seq)
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    expect(attempted?.messages).toContainEqual(checkpoint.data)
    expect(attempted?.messages).not.toContainEqual(original.data.message)
    expect(attempted?.messages.some((message) => message.content.some((block) => block.type === 'image'))).toBe(true)
    const kept = events.find((event) => event.seq === image.seq)
    assert.ok(kept?.type === 'user/message')
    expect(attempted?.messages).toContainEqual(kept.data)
    const trigger = events.find(
      (event) =>
        event.type === 'user/message' && event.data.source.kind === 'user' && event.data.content.some((block) => block.type === 'text' && block.text === input)
    )
    assert.ok(trigger?.type === 'user/message')
    const messages = attempted?.messages ?? []
    const matches = (data: unknown) => messages.filter((message) => isDeepStrictEqual(message, data))
    expect(matches(trigger.data)).toHaveLength(1)
    expect(matches(checkpoint.data)).toHaveLength(1)
    expect(matches(kept.data)).toHaveLength(1)
    expect(messages.at(-1)).toEqual(trigger.data)
    const order = [kept.data, checkpoint.data, trigger.data].map((data) => messages.findIndex((message) => isDeepStrictEqual(message, data)))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((left, right) => left - right)).toEqual(order)
  }, modules)
})

it('does not compact when the protected image turn is the only completed turn', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal-none', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const before = [...agent.session.surface.nodes]
    const requests = fixture.model.requests.length
    const pressure: { U: number; B: number }[] = []
    fixture.ctx.on(
      'agent/pre-step',
      async (input, next) => {
        const decision = await next()
        if (input.agent !== agent || decision.kind !== 'enter') return decision
        const budget = await measureCapacityBudget({
          agent,
          signal: input.signal,
          admitted: decision.messages,
          target: input.modelSelection,
          systemRebuildTokens: 0,
        })
        if (budget) pressure.push({ U: budget.U, B: budget.B })
        return decision
      },
      { prepend: true }
    )
    const { events } = await inducePressure(fixture, agent, 200, 'Continue after the image.')
    expect(pressure).toHaveLength(1)
    expect(pressure[0].U).toBeGreaterThan(pressure[0].B)
    expect(events.filter((event) => event.type === 'compaction/summary')).toEqual([])
    expect(events.filter((event) => event.type === 'compaction/start')).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    expect(agent.session.surface.nodes).toEqual(before)
    expect(agent.session.surface.nodes).toContain(image.seq)
    expect(fixture.model.requests).toHaveLength(requests)
  }, modules)
})

it('compacts an isolated turn beside verifiable retained image text', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal-note', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const { events } = await inducePressure(fixture, agent, fixture.ctx.tokenMeter.estimateMessage(east.data.message), 'Continue after the image.')
    const adoption = events.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption, 'the closed turn after the protected content should be selectable')
    expect(adoption.data.shadowedSeqs).toContain(east.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(image.seq)
    expect(agent.session.surface.nodes).toContain(image.seq)
    expect(agent.session.surface.nodes).not.toContain(east.seq)
  }, modules)
})

it('does not compact across a retained user message whose text no evidence can verify', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal-cited', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const cited = agent.session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: imageBlocks('Cited note that no source list can verify.') }),
      { surfaceOp: 'append', sourceEventSeqs: [image.seq] }
    )
    const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
    const before = [...agent.session.surface.nodes]
    const requests = fixture.model.requests.length
    const { events } = await inducePressure(fixture, agent, fixture.ctx.tokenMeter.estimateMessage(east.data.message), 'Continue after the cited note.')
    expect(events.filter((event) => event.type === 'compaction/summary')).toEqual([])
    expect(events.filter((event) => event.type === 'compaction/start')).toEqual([])
    expect(agent.session.surface.nodes).toEqual(before)
    expect(agent.session.surface.nodes).toContain(cited.seq)
    expect(agent.session.surface.nodes).toContain(image.seq)
    expect(agent.session.surface.nodes).toContain(east.seq)
    expect(fixture.model.requests).toHaveLength(requests)
  }, modules)
})

it('does not retry an overflow recovery with no safe candidate and keeps the image in place', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-multimodal-overflow-none', capacityPresets.managed)
    const image = await sendImage(agent, 'An image of the sample paper.')
    const before = [...agent.session.surface.nodes]
    const limit = fixture.model.requests[0].estimatedInputTokens + 10
    fixture.model.setRoute('fixture', { contextWindow: 100_000, maxInputTokens: limit })
    const input = 'Continue the review under these additional constraints. '.repeat(44)
    const requests = fixture.model.requests.length
    const observed: string[] = []
    fixture.ctx.on('agent/request-error', ({ failure }, next) => {
      observed.push(failure.code)
      return next()
    })
    await send(agent, input)
    expect(observed).toEqual([CONTEXT_WINDOW_EXCEEDED_CODE])
    expect(fixture.model.requests).toHaveLength(requests + 1)
    const events = await agent.session.readEvents()
    expect(events.filter((event) => event.type === 'compaction/start')).toEqual([])
    expect(agent.session.surface.nodes.slice(0, before.length)).toEqual(before)
    expect(agent.session.surface.nodes).toContain(image.seq)
  }, modules)
})

it('does not cut a current tool group when the retained side holds an unverifiable cited message', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-interior-cited', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const cited = agent.session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: imageBlocks('Cited note that no source list can verify.') }),
      { surfaceOp: 'append', sourceEventSeqs: [image.seq] }
    )
    const { events, requests, first, second } = await pressureTwoToolGroups(fixture, agent)
    assert.ok(first?.type === 'tool/result' && second?.type === 'tool/result')
    expect(events.filter((event) => event.type === 'compaction/summary')).toEqual([])
    expect(events.filter((event) => event.type === 'compaction/start')).toEqual([])
    const nodes = [...agent.session.surface.nodes]
    expect(nodes).toContain(cited.seq)
    expect(nodes).toContain(first.seq)
    expect(nodes).toContain(second.seq)
    expect(fixture.model.requests.slice(requests).map(({ outcome }) => outcome)).toEqual(['tool', 'tool'])
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
  }, modules)
})

it('still cuts a current tool group when the retained side is verifiable', async () => {
  await withCapacityFixture(async (fixture) => {
    const { agent } = await fixture.create('auto-interior-control', capacityPresets.managed, { maxTokens: outputTokens })
    const image = await sendImage(agent, 'An image of the sample paper.')
    const { events, requests, first, second } = await pressureTwoToolGroups(fixture, agent)
    assert.ok(first?.type === 'tool/result' && second?.type === 'tool/result')
    const adoption = events.find((event) => event.type === 'compaction/summary')
    assert.ok(adoption, 'the current tool groups should stay selectable beside verifiable retained content')
    expect(adoption.data.shadowedSeqs).toContain(first.seq)
    expect(adoption.data.shadowedSeqs).not.toContain(image.seq)
    expect(fixture.model.requests.slice(requests).map(({ outcome }) => outcome)).toEqual(['tool', 'tool', 'answer'])
    const delivered = fixture.model.requests.at(-1)
    const checkpoint = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
    assert.ok(checkpoint)
    expect(delivered?.messages).toContainEqual(checkpoint.data)
    const kept = (await agent.session.readEvents()).find((event) => event.seq === image.seq)
    assert.ok(kept?.type === 'user/message')
    expect(delivered?.messages).toContainEqual(kept.data)
    expect(agent.session.surface.nodes).toContain(image.seq)
  }, modules)
})

it('does not shadow a question turn whose state depends on a retained late reply', async () => {
  await withQuestionFixture(
    async (fixture) => {
      const { ctx, create, questions, model, workspace } = fixture
      const handle = await create('auto-multimodal-question', capacityPresets.managed)
      const { agent } = handle
      const question = {
        id: 'layout',
        question: 'Which layout should be used for this print job?',
        options: [{ label: 'One', description: 'For the printed scope' }, { label: 'Two' }],
      }
      const rows = Array.from({ length: 55 }, (_, row) => `Reading ${row} from north: the recorded diagnostic stayed within the local tolerance.`)
      await writeFile(join(workspace, 'north.log'), rows.join('\n'))
      const enqueueRead = ctx.on('agent/request', async ({ agent: subject, step }, next) => {
        if (subject === agent && step === 2) {
          model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: 'north.log' }, callId: 'question-read' } })
        }
        return next()
      })
      const callId = await questions.ask(agent, [question], 'defer', { prompt: 'Review the northern runner before asking.' })
      enqueueRead()
      const events = await agent.session.readEvents()
      const original = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === callId)
      const north = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'question-read')
      assert.ok(original?.type === 'tool/result' && north?.type === 'tool/result')
      for (const result of [north, original]) {
        await expect.poll(() => read(ctx, agent.session).presented.get(result.seq)?.complete).toBe(true)
      }
      const image = await sendImage(agent, 'An image of the sample paper.')
      expect(questions.answer(agent, callId, { answers: [{ id: question.id, selected: ['One'] }] })).toBe(true)
      await agent.whenIdle()
      const reply = (await agent.session.readEvents()).find((event) => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
      assert.ok(reply?.type === 'user/message')
      const east = await recordRead(fixture, agent, 'east', 'Review the eastern runner.', 55)
      const { events: after } = await inducePressure(
        fixture,
        agent,
        fixture.ctx.tokenMeter.estimateMessage(east.data.message),
        'Continue after the late reply.'
      )
      const adoption = after.find((event) => event.type === 'compaction/summary')
      assert.ok(adoption, 'the later closed turn should stay selectable beside the protected question')
      expect(adoption.data.shadowedSeqs).toContain(east.seq)
      expect(adoption.data.shadowedSeqs).not.toContain(original.seq)
      expect(adoption.data.shadowedSeqs).not.toContain(north.seq)
      expect(adoption.data.shadowedSeqs).not.toContain(reply.seq)
      expect(adoption.data.shadowedSeqs).not.toContain(image.seq)
      const nodes = [...agent.session.surface.nodes]
      retainedInOrder(nodes, [original.seq, north.seq, image.seq, reply.seq])
    },
    { composition: modules }
  )
})

const layoutQuestion = {
  id: 'layout',
  question: 'Which layout should be used for this print job?',
  options: [{ label: 'One', description: 'For the printed scope' }, { label: 'Two' }],
}
const layoutAnswer = { answers: [{ id: layoutQuestion.id, selected: ['One'] }] }

it('does not cut a current tool group across a pending question whose late reply stays in place', async () => {
  await withQuestionFixture(
    async (fixture) => {
      const { create, questions, model, workspace } = fixture
      const { agent } = await create('auto-interior-pending-question', capacityPresets.managed)
      await writeFile(join(workspace, 'first.txt'), readFixtureLines.join('\n') + '\n')
      await writeFile(join(workspace, 'second.txt'), readFixtureLines.slice(0, 30).join('\n') + '\n')
      const start = agent.session.seq
      const requests = model.requests.length
      model.enqueue(
        agent,
        { outcome: 'tool', tool: { name: questionTool, arguments: { questions: [layoutQuestion] }, callId: 'open-question' } },
        {
          outcome: 'tool',
          tool: { name: 'read', arguments: { file_path: 'first.txt' }, callId: 'first-read' },
          async beforeReply() {
            expect(questions.answer(agent, ToolCallId('open-question'), layoutAnswer)).toBe(true)
          },
        },
        {
          outcome: 'tool',
          tool: { name: 'read', arguments: { file_path: 'second.txt' }, callId: 'second-read' },
          async beforeReply() {
            const measured = model.requests.at(-1)!.estimatedInputTokens
            const window = measured - 250
            model.setRoute('fixture', { contextWindow: window, maxInputTokens: window })
          },
        }
      )
      try {
        await send(agent, 'Ask the layout question, then review the two reports.')
      } finally {
        model.setRoute('fixture', { contextWindow: 100_000 })
      }
      const events = await agent.session.readEvents(start)
      const pending = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'open-question')
      const first = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'first-read')
      const second = events.find((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'second-read')
      const reply = events.find((event) => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
      assert.ok(pending?.type === 'tool/result' && first?.type === 'tool/result' && second?.type === 'tool/result' && reply?.type === 'user/message')
      expect(events.filter((event) => event.type === 'compaction/summary')).toEqual([])
      expect(events.filter((event) => event.type === 'compaction/start')).toEqual([])
      const nodes = [...agent.session.surface.nodes]
      retainedInOrder(nodes, [pending.seq, first.seq, reply.seq, second.seq])
      expect(model.requests.slice(requests).map(({ outcome }) => outcome)).toEqual(['tool', 'tool', 'tool'])
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    },
    { composition: modules }
  )
})
