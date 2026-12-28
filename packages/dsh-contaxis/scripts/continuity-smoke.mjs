import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

export async function runContinuitySmoke(root, phase, baseline, compose) {
  const { send, withDshFixture } = await import('./dsh-fixture.ts')
  const { askForBasis, choices, choiceAnswer, correctBasis, declareBasis, followAcceptance, interruption, readBasis, recallCheckpointRow } =
    await import('./continuity-fixture.ts')
  const { assertExcerpt, assertRows, body, lineSpan, occurrences, ordinaryTurn, originalRead, pairedRead, query, record, recordFile, row, toolResults } =
    await import('./recovery-fixture.ts')

  for (const scenario of ['linked', 'covered', 'skipped', 'revised', 'retired']) {
    const directory = join(root, 'continuity-' + scenario)
    const workspace = join(directory, 'workspace')
    const dataFile = join(directory, 'session.jsonl')
    const metadataFile = join(directory, 'seed.json')
    const seed = phase === 'reopen' ? JSON.parse(readFileSync(metadataFile, 'utf8')) : undefined
    const name = 'continuity-' + scenario
    await withDshFixture(async ({ ctx, create, resume, model, workspace: fixtureWorkspace }) => {
      const fixtureRoot = dirname(fixtureWorkspace)
      if (seed) {
        assert.notEqual(seed.pid, process.pid)
        const restored = join(fixtureRoot, seed.path)
        mkdirSync(dirname(restored), { recursive: true })
        copyFileSync(dataFile, restored)
        writeFileSync(join(workspace, recordFile), record(9000))
      } else {
        mkdirSync(workspace, { recursive: true })
        writeFileSync(join(workspace, recordFile), record())
      }
      const { engine, presetId, unregister, hostFiber } = await compose(ctx, root, workspace, directory)
      const handle = await (seed ? resume : create)(name, presetId)
      const { agent } = handle
      const { session } = agent
      const turn = (input) => ordinaryTurn(model, agent, input)
      const evidence = []
      const ask = async (line) => {
        const tool = 'ask_user_question'
        const callId = 'acceptance-' + scenario
        const question = choices('verification-' + scenario, [readBasis(16), readBasis(32), '只查看纸张样张'])
        const answer = line === undefined ? choiceAnswer(question.id) : choiceAnswer(question.id, readBasis(line))
        let prompted = false
        const off = ctx.on('user-questions/request', (request, next) => {
          if (request.agent !== agent) return next()
          prompted = true
          assert.equal(request.questions[0].id, question.id)
          return structuredClone(answer)
        })
        const count = model.requests.length
        try {
          model.enqueue(agent, { outcome: 'tool', tool: { name: tool, callId, arguments: { questions: [question] } } })
          await send(agent, askForBasis)
        } finally {
          off()
        }
        assert.ok(prompted, 'The official question tool must call the fixture client')
        assert.deepEqual(
          model.requests.slice(count).map(({ purpose, outcome }) => [purpose, outcome]),
          [
            [undefined, 'tool'],
            [undefined, 'answer'],
          ]
        )
        const result = model.requests.at(-1).messages.find((message) => message.role === 'tool' && message.toolCallId === callId)
        assert.ok(result && !result.isError)
      }
      const compact = async (index) => {
        const file = 'old-inventory-' + index + '.txt'
        const lines = Array.from(
          { length: 64 },
          (_, line) =>
            'Archived loading manifest ' + index + ', entry ' + line + '. Verify shipping tag and crate dispatch details in the backup inventory ledger.'
        )
        writeFileSync(join(workspace, file), lines.join('\r\n') + '\r\n')
        await originalRead(model, agent, file)
        const count = model.requests.length
        const result = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
        assert.equal(result?.result.kind, 'success', result?.result.text)
        assert.equal(model.requests.length, count)
        const adoption = (await session.readEvents()).findLast(({ type }) => type === 'compaction/summary')
        assert.equal(adoption?.data.sourceCommandId, result.commandId)
        assert.equal(adoption.data.llmStreamCall, undefined)
      }
      const follow = async (source, label, wanted = []) => {
        const count = (await toolResults(agent)).length
        const boundary = session.seq
        const request = await turn(followAcceptance)
        const { messages } = request
        const writes = (await toolResults(agent)).slice(count)
        assert.deepEqual(
          (await session.readEvents(boundary)).filter(({ type }) => type === 'user/message').map(({ data }) => [data.source.kind, body(data)]),
          [['user', followAcceptance]]
        )
        assert.equal(occurrences(messages, row(16, 9000)) + occurrences(messages, row(18, 9000)), 0)
        const observation = {
          label,
          inputTokens: request.estimatedInputTokens,
          writes: writes.length,
          copies: Object.fromEntries([16, 18, 32].map((line) => [line, occurrences(messages, row(line))])),
        }
        if (scenario === 'retired') {
          assert.equal(occurrences(messages, row(16)), 0)
          assert.ok(!messages.some(({ id }) => id === source.data.message.id))
          const checkpoint = messages.find(({ source: origin }) => origin?.kind === 'compact-checkpoint')
          assert.ok(checkpoint && body(checkpoint).includes(readBasis(16)))
          const { start, end } = lineSpan(source, 16)
          const address = '#' + source.seq + ' block 0 [' + start + ',' + end + ')'
          const view = session.deriveMessages()
          const modelCalls = model.requests.length
          const inspected = await ctx.commands.execute(agent, '/probe', [], new AbortController().signal)
          assert.equal(inspected?.result.kind, 'success')
          observation.exactLocation = inspected.result.text.includes(address)
          assert.equal(observation.exactLocation, !baseline, 'Expected the exact retired acceptance location')
          assert.ok(!inspected.result.text.includes(row(16)))
          assert.deepEqual(session.deriveMessages(), view)
          assert.equal(model.requests.length, modelCalls)
          assert.equal(writes.length, 0)
          evidence.push(observation)
          if (seed) {
            const { opening, continuation, args } = await recallCheckpointRow(model, agent, request, source.seq)
            assert.equal(occurrences(continuation.messages, row(16)), 0)
            evidence.push({
              label: 'checkpoint-tool-delivery',
              address: args,
              copies: { 16: 0, 32: 1 },
              calls: 2,
              inputTokens: [opening.estimatedInputTokens, continuation.estimatedInputTokens],
            })
          }
          return
        }
        const result = pairedRead(messages, source)
        const visible = new Set(session.surface.nodes)
        const output = (await toolResults(agent)).find((event) => visible.has(event.seq) && event.data.message.id === result.id)
        assert.ok(output)
        assert.deepEqual(result, output.data.message)
        await ctx.contaxisHost.waitForPresentation(session, new AbortController().signal)
        const receipt = ctx.contaxisHost.read(session).presented.get(output.seq)
        assert.ok(receipt)
        assert.equal((await session.readEvents(receipt.replySeq, receipt.replySeq + 1))[0]?.type, 'assistant/message')
        assertRows(messages, result, [32, ...wanted])
        for (const line of [16, 18].filter((number) => !wanted.includes(number))) assert.equal(occurrences(messages, row(line)), 0)
        const writesExpected = !baseline && label === 'first' && (scenario === 'linked' || scenario === 'revised') ? 1 : 0
        assert.equal(writes.length, writesExpected)
        evidence.push({
          ...observation,
          original: source.seq,
          output: output.seq,
          reply: receipt.replySeq,
          call: result.toolCallId,
          toolTokens: ctx.tokenMeter.estimateMessage(result),
        })
      }
      try {
        assert.ok(ctx.agentPresets.serviceFor(agent, 'compaction') instanceof engine.default)
        const source = seed ? (await toolResults(agent)).find(({ seq }) => seq === seed.original) : await originalRead(model, agent)
        assert.ok(source)
        if (!seed) {
          assertExcerpt((await turn('继续整理读取结果。')).messages, source)
          if (scenario === 'revised') {
            await turn(declareBasis(16))
            await turn(correctBasis(declareBasis(16), declareBasis(18)))
          } else {
            if (scenario === 'retired') await compact(1)
            await ask(scenario === 'skipped' ? undefined : scenario === 'covered' ? 32 : 16)
          }
          await turn(interruption)
          if (scenario === 'retired') await compact(2)
        }
        const wanted = baseline ? [] : scenario === 'linked' ? [16] : scenario === 'revised' ? [18] : []
        await follow(source, seed ? 'cold' : 'first', wanted)
        if (scenario !== 'retired') await follow(source, 'repeat', wanted)
        if (scenario === 'revised' && seed) {
          const historical = await turn(query(16))
          assertRows(historical.messages, pairedRead(historical.messages, source), [16, 32, ...wanted])
          await follow(source, 'after-historical', [16, ...wanted])
        }
        if (!seed) {
          assert.ok(await ctx.sessions.flush(session))
          const location = (await ctx.sessionPersistence.stat(session.id))?.location
          assert.equal(location?.kind, 'jsonl')
          const path = relative(fixtureRoot, location.path)
          assert.ok(!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
          copyFileSync(location.path, dataFile)
          writeFileSync(metadataFile, JSON.stringify({ pid: process.pid, path, original: source.seq }))
        }
        const auxiliaryCalls = model.requests.filter(({ purpose }) => purpose !== undefined).length
        assert.equal(auxiliaryCalls, 0)
        process.stdout.write(
          JSON.stringify({ suite: 'continuity', scenario, phase, pid: process.pid, evidence, calls: model.requests.length, auxiliaryCalls }) + '\n'
        )
      } finally {
        await handle.dispose()
        await unregister()
        await hostFiber.dispose()
      }
    })
  }
}
