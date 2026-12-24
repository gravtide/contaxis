import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sessionId = 'packed-capacity'
const presetId = 'packed-capacity-preset'
const sourceLine = 'Smoke fixture original evidence 🧭'
const filename = 'observations.txt'
const latestRequirement = '移交前核对原始异常行，保留引用。'
const diskUpdate = 'Replacement physical file after durable compaction.'
// Keep headroom so the absolute workspace path the read tool echoes in its <path>
// envelope (and the token meter prices) cannot shift the compaction schedule across hosts.
const route = { contextWindow: 5_000 }
const outputReservation = 256

function observationRows(batch) {
  const lines = Array.from({ length: 64 }, (_, index) => 'Fixture observation ' + (index + 1) + ' from batch ' + batch + ' with supporting diagnostic details.')
  lines[30] = batch === 0 ? sourceLine : 'Batch ' + batch + ' observation remains pending.'
  return lines.join('\r\n') + '\r\n'
}

async function compose(ctx, root, workspace) {
  const [host, preset, engine, { default: Group }, { default: LocalFileSystem }, { default: WorkingDirectory }, toolFs] = await Promise.all([
    import('dsh-contaxis'),
    import('dsh-contaxis/preset'),
    import('dsh-contaxis/engine'),
    import('@deepseek-ai/cordis-plugin-group'),
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-working-directory'),
    import('@deepseek-ai/dsh-tool-fs'),
  ])
  ctx.baseUrl = pathToFileURL(join(root, 'package.json')).href
  await ctx.plugin(LocalFileSystem, { cwd: workspace })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: workspace })
  await ctx.plugin(toolFs, { read: true, readImage: false, write: false, edit: false, applyPatch: false })
  const hostFiber = await ctx.plugin(host)
  const { promise, resolve, reject } = Promise.withResolvers()
  const timeout = setTimeout(() => reject(new Error('Packed root did not provide contaxisHost')), 5_000)
  const waiter = ctx.inject(['contaxisHost'], () => resolve())
  try {
    await promise
  } finally {
    clearTimeout(timeout)
    await waiter.dispose()
  }

  Object.assign(ctx.loader.builtins, { 'smoke-group': Group })
  const unregister = await ctx.agentPresets.register({
    id: presetId,
    plugins: [
      {
        id: 'compaction',
        name: 'cordis:smoke-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [{ id: 'engine', name: 'dsh-contaxis/engine', config: { auto: false } }],
      },
      { id: 'contaxis', name: 'dsh-contaxis/preset', config: { localManagement: true, capacityManagement: true } },
    ],
  })
  return { engine, preset, unregister, hostFiber }
}

async function worker(phase, root, fixtureUrl) {
  const { withDshFixture, send } = await import(fixtureUrl)
  await withDshFixture(async ({ ctx, workspace: fixtureWorkspace, create, resume, model }) => {
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const dataRoot = dirname(fixtureWorkspace)
    const persistedRoot = join(root, 'persisted')
    const metadataPath = join(persistedRoot, 'handoff.json')
    const { engine, preset, unregister, hostFiber } = await compose(ctx, root, workspace)
    assert.equal(typeof preset.apply, 'function')
    const seed = phase === 'reopen' ? JSON.parse(readFileSync(metadataPath, 'utf8')) : undefined
    if (seed) {
      assert.notEqual(seed.pid, process.pid, 'JSONL must reopen in a fresh process')
      const restored = join(dataRoot, seed.artifact)
      mkdirSync(dirname(restored), { recursive: true })
      copyFileSync(join(persistedRoot, seed.artifact), restored)
    }

    const options = { maxTokens: outputReservation }
    const { agent, dispose } = await (seed ? resume(sessionId, presetId, options) : create(sessionId, presetId, options))
    const { session } = agent
    const run = (line) => ctx.commands.execute(agent, line, [], new AbortController().signal)
    try {
      const service = ctx.agentPresets.serviceFor(agent, 'compaction')
      assert.ok(service instanceof engine.default, 'The preset must load the packaged engine')
      assert.equal(service.config.auto, false)
      assert.equal(ctx.get('compaction'), undefined)
      assert.equal(ctx.agentPresets.serviceFor(agent, 'toolResultPruner'), undefined)
      assert.equal(ctx.commands.find(agent, 'compact')?.definitionId, '@deepseek-ai/dsh-command-compact')
      assert.equal(ctx.commands.find(agent, 'recall')?.input?.hint, '#event block [start,end)')
      assert.equal((await run('/ctx'))?.result.kind, 'success')

      if (seed) {
        const restoredModel = 'fixture-after-reopen'
        const reopenedWindow = route.contextWindow - 500
        model.setRoute(restoredModel, { contextWindow: reopenedWindow, maxInputTokens: reopenedWindow - outputReservation })
        agent.model.select({ provider: 'fixture', model: restoredModel })
        assert.equal(readFileSync(join(workspace, filename), 'utf8'), diskUpdate)
        const adoption = await engine.readCompactionAdoption(session, seed.checkpointSeq)
        assert.ok(adoption, 'The packed engine must recover the durable adoption')
        assert.equal(adoption.start.data.sourceCommandId, undefined)
        const manual = await engine.readCompactionAdoption(session, seed.manualSeq)
        assert.equal(manual?.start.data.sourceCommandId, seed.commandId)
        assert.ok(manual?.checkpoint.sourceEventSeqs.includes(seed.originalSeq))
        const sources = [...adoption.summary.data.shadowedSeqs]
        while (sources.length && !sources.includes(seed.manualSeq)) {
          const seq = sources.pop()
          assert.ok(seq < seed.checkpointSeq, 'Compaction provenance must point back in the log')
          const earlier = await engine.readCompactionAdoption(session, seq)
          if (earlier) {
            assert.ok(earlier.summary.data.shadowedSeqs.every((source) => source < seq))
            sources.push(...earlier.summary.data.shadowedSeqs)
          }
        }
        assert.ok(sources.includes(seed.manualSeq), 'Current checkpoint must lead back to the original adoption')
        assert.ok(session.surface.nodes.includes(seed.checkpointSeq))
        assert.ok(!session.surface.nodes.includes(seed.originalSeq))
        const [source] = await session.readEvents(seed.originalSeq, seed.originalSeq + 1)
        assert.equal(source?.type, 'tool/result')
        assert.equal(source.data.message.id, seed.originalId)
        assert.equal(source.data.message.content[0]?.type, 'text')
        const text = Array.from(source.data.message.content[0].text)
        assert.equal(text.slice(seed.span.start, seed.span.end).join(''), sourceLine)
        assert.ok(!session.deriveMessages().some(({ id }) => id === seed.originalId))

        await send(agent, 'Continue from the restored checkpoint.')
        assert.equal(model.requests.length, 1)
        assert.equal(model.requests[0].purpose, undefined)
        assert.equal(model.requests[0].model, restoredModel)
        assert.equal(model.requests[0].outcome, 'answer')
        assert.equal(session.requestContext()?.contextWindow, reopenedWindow)
        assert.ok(JSON.stringify(model.requests[0].messages).includes(latestRequirement))
        const reopenedAdoptions = (await session.readEvents()).filter(({ type }) => type === 'compaction/summary')
        assert.ok(reopenedAdoptions.length >= seed.compactions)

        const toolName = 'contaxis_recall'
        assert.ok(model.requests[0].toolNames.includes(toolName), 'The packed preset must advertise the historical read tool')
        const args = { seq: seed.originalSeq, block: 0, ...seed.span }
        for (const [callId, prompt] of [
          ['cold-recall', 'Recover the original observation for the active handoff.'],
          ['repeat-cold-recall', 'Request the same historical range again.'],
        ]) {
          model.enqueue(agent, { outcome: 'tool', tool: { name: toolName, callId, arguments: args } })
          await send(agent, prompt)
          const result = model.requests.at(-1).messages.find((message) => message.role === 'tool' && message.toolCallId === callId)
          assert.ok(result, 'The adapter must receive the actual tool result for ' + callId)
          assert.equal(result.isError, false)
          const textBlocks = result.content.filter(({ type }) => type === 'text').map(({ text }) => text)
          if (callId === 'cold-recall') {
            assert.ok(textBlocks.includes(sourceLine), 'The historical slice must match the original Unicode text')
            assert.ok(!textBlocks.join('\n').includes(diskUpdate))
          } else {
            assert.ok(textBlocks.some((text) => text.includes('Already visible')))
            assert.ok(!textBlocks.join('\n').includes(sourceLine), 'Repeated recovery must not duplicate the historical text')
          }
        }
        assert.equal(model.requests.length, 5)
        assert.ok(model.requests.every(({ model: route, purpose, outcome }) => route === restoredModel && purpose === undefined && outcome !== 'overflow'))
        return
      }

      const read = async (prompt) => {
        model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: filename } } })
        await send(agent, prompt)
      }
      writeFileSync(join(workspace, filename), observationRows(0))
      await read('Read the historical observations.')
      assert.equal(model.requests.length, 2)
      const original = (await session.readEvents()).find(({ type }) => type === 'tool/result')
      assert.ok(original && original.data.message.isError === false)
      assert.equal(original.data.message.content[0]?.type, 'text')
      const originalText = original.data.message.content[0].text
      assert.ok(originalText.includes(sourceLine))
      assert.ok(model.requests[1].messages.some(({ id }) => id === original.data.message.id))

      const command = await run('/compact')
      assert.equal(command?.result.kind, 'success', command?.result.text)
      assert.match(command.result.text, /^Contaxis: Compacted .*\nConversation budget usage .* → /u)
      const evidence = await session.readEvents()
      const done = evidence.find(({ type, data }) => type === 'command/done' && data.commandId === command.commandId)
      assert.equal(done?.data.text, command.result.text)
      assert.equal(done.data.sourceEventSeq, undefined)
      const checkpoints = evidence.filter((event) => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
      assert.equal(checkpoints.length, 1)
      const [checkpoint] = checkpoints
      const adoption = await engine.readCompactionAdoption(session, checkpoint.seq)
      assert.ok(adoption)
      assert.equal(adoption.start.data.sourceCommandId, command.commandId)
      assert.equal(adoption.summary.data.model, 'contaxis-handoff')
      assert.ok(!Object.hasOwn(adoption.summary.data, 'llmStreamCall'))
      assert.ok(checkpoint.sourceEventSeqs.includes(original.seq))
      assert.equal(model.requests.length, 2, 'Manual compaction must compile locally')

      await send(agent, 'Continue after the handoff.')
      assert.equal(model.requests.length, 3)
      assert.ok(model.requests.every(({ purpose, outcome }) => purpose === undefined && outcome !== 'overflow'))
      assert.ok(model.requests[2].messages.some(({ id }) => id === checkpoint.data.id))

      model.setRoute('fixture', route)
      for (let batch = 1; batch <= 6; batch++) {
        writeFileSync(join(workspace, filename), observationRows(batch))
        await read(batch === 3 ? latestRequirement : 'Review the observations from batch ' + batch + '.')
      }
      await send(agent, 'Continue preparing the final calibration record.')
      const history = await session.readEvents()
      const summaries = history.filter(({ type }) => type === 'compaction/summary')
      assert.ok(summaries.length >= 3, 'Expected multiple automatic compactions after the manual checkpoint')
      assert.ok(summaries.every(({ data }) => data.model === 'contaxis-handoff' && !Object.hasOwn(data, 'llmStreamCall')))
      const current = history
        .filter(({ type, data, seq }) => type === 'user/message' && data.source.kind === 'compact-checkpoint' && session.surface.nodes.includes(seq))
        .at(-1)
      assert.ok(current && current.seq > checkpoint.seq)
      assert.ok(!session.surface.nodes.includes(checkpoint.seq))
      assert.ok(JSON.stringify(model.requests.at(-1).messages).includes(latestRequirement))
      assert.equal(model.requests.length, 16)
      assert.ok(model.requests.every(({ purpose, outcome }) => purpose === undefined && outcome !== 'overflow'))
      const measured = model.requests.slice(3)
      const first = originalText.indexOf(sourceLine)
      assert.ok(first >= 0)
      const start = Array.from(originalText.slice(0, first)).length
      const span = { start, end: start + Array.from(sourceLine).length }
      process.stdout.write(
        'Packed capacity replay: ' +
          JSON.stringify({
            compactions: summaries.length,
            modelCalls: model.requests.length,
            summaryCalls: 0,
            peakInput: Math.max(...measured.map(({ estimatedInputTokens }) => estimatedInputTokens)),
            finalInput: measured.at(-1).estimatedInputTokens,
          }) +
          '\n'
      )

      await ctx.sessions.flush(session)
      const location = (await ctx.sessionPersistence.stat(session.id))?.location
      assert.equal(location?.kind, 'jsonl')
      const artifact = relative(dataRoot, location.path)
      assert.ok(!isAbsolute(artifact) && artifact !== '..' && !artifact.startsWith('..' + sep))
      const destination = join(persistedRoot, artifact)
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(location.path, destination)
      writeFileSync(
        metadataPath,
        JSON.stringify({
          pid: process.pid,
          artifact,
          commandId: command.commandId,
          checkpointSeq: current.seq,
          manualSeq: checkpoint.seq,
          compactions: summaries.length,
          span,
          originalSeq: original.seq,
          originalId: original.data.message.id,
        })
      )
    } finally {
      await dispose()
      assert.equal(ctx.agents.get(sessionId), undefined)
      await unregister()
      assert.ok(!ctx.agentPresets.inspectCompositions().some(({ id }) => id === presetId))
      await hostFiber.dispose()
      assert.equal(hostFiber.uid, null)
      assert.equal(ctx.get('contaxisHost'), undefined)
    }
  })
}

function runSmoke(tarball = new URL('../.cache/dsh-contaxis.tgz', import.meta.url)) {
  const fixture = new URL('../test/support/dsh-fixture.ts', import.meta.url)
  const hostModules = fileURLToPath(new URL('../node_modules/', import.meta.url))
  const temp = mkdtempDisposableSync(join(tmpdir(), 'contaxis-capacity-smoke-'))
  try {
    const root = temp.path
    copyFileSync(tarball, join(root, 'bundle.tgz'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, dependencies: { 'dsh-contaxis': 'file:bundle.tgz' } }))
    const env = { ...process.env, DSH_HOME: join(root, 'home'), TMP: root, TEMP: root, TMPDIR: root }
    for (const name of ['NODE_OPTIONS', 'NODE_PATH']) delete env[name]
    execSync('npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund --no-package-lock', { cwd: root, env, stdio: 'inherit' })
    const packed = JSON.parse(readFileSync(join(root, 'node_modules', 'dsh-contaxis', 'package.json'), 'utf8'))
    for (const entry of ['.', './preset', './engine']) assert.ok(packed.exports?.[entry], 'Missing packed export: ' + entry)
    const hostPackages = new Set([
      ...Object.keys(packed.peerDependencies),
      '@deepseek-ai/cordis-plugin-group',
      '@deepseek-ai/dsh-fs-local',
      '@deepseek-ai/dsh-working-directory',
    ])
    for (const name of hostPackages) {
      const link = join(root, 'node_modules', name)
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(realpathSync(join(hostModules, name)), link, 'junction')
    }

    const script = join(root, 'capacity-smoke.mjs')
    copyFileSync(fileURLToPath(import.meta.url), script)
    for (const phase of ['write', 'reopen']) {
      if (phase === 'reopen') writeFileSync(join(root, 'workspace', filename), diskUpdate)
      execFileSync(process.execPath, [script, phase, root, fixture.href], { cwd: root, env, stdio: 'inherit', timeout: 30_000 })
    }
    process.stdout.write('Packed capacity smoke passed in two processes.\n')
  } finally {
    temp.remove()
  }
}

const [phase, root, fixtureUrl] = process.argv.slice(2)
if (root && fixtureUrl && (phase === 'write' || phase === 'reopen')) await worker(phase, root, fixtureUrl)
else {
  assert.equal(root, undefined, 'Usage: node scripts/capacity-smoke.mjs [local-tarball]')
  runSmoke(phase)
}
