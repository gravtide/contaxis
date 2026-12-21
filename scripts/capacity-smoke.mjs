import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sessionId = 'packed-capacity'
const presetId = 'packed-capacity-preset'
const sourceLine = 'Smoke fixture original evidence 🧭'

async function compose(ctx, root, workspace) {
  const [host, preset, engine, compact, { default: Group }, { default: LocalFileSystem }, { default: WorkingDirectory }, toolFs] = await Promise.all([
    import('dsh-contaxis'),
    import('dsh-contaxis/preset'),
    import('dsh-contaxis/engine'),
    import('@deepseek-ai/dsh-command-compact'),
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

  Object.assign(ctx.loader.builtins, { 'smoke-group': Group, 'smoke-compact': compact })
  const unregister = await ctx.agentPresets.register({
    id: presetId,
    plugins: [
      {
        id: 'compaction',
        name: 'cordis:smoke-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'engine', name: 'dsh-contaxis/engine', config: { auto: false } },
          { id: 'compact', name: 'cordis:smoke-compact' },
        ],
      },
      { id: 'contaxis', name: 'dsh-contaxis/preset', config: { localManagement: true, capacityManagement: true } },
    ],
  })
  return { engine, preset, unregister, hostFiber }
}

async function worker(phase, root, fixtureUrl) {
  const { withDshFixture, send } = await import(fixtureUrl)
  await withDshFixture(async ({ ctx, workspace, create, resume, model }) => {
    const persistedRoot = join(root, 'persisted')
    const metadataPath = join(persistedRoot, 'handoff.json')
    const { engine, preset, unregister, hostFiber } = await compose(ctx, root, workspace)
    assert.equal(typeof preset.apply, 'function')
    const seed = phase === 'reopen' ? JSON.parse(readFileSync(metadataPath, 'utf8')) : undefined
    if (seed) {
      assert.notEqual(seed.pid, process.pid, 'JSONL must reopen in a fresh process')
      const restored = join(dirname(workspace), seed.artifact)
      mkdirSync(dirname(restored), { recursive: true })
      copyFileSync(join(persistedRoot, seed.artifact), restored)
    }

    const { agent, dispose } = await (seed ? resume(sessionId, presetId) : create(sessionId, presetId))
    const { session } = agent
    const run = (line) => ctx.commands.execute(agent, line, [], new AbortController().signal)
    try {
      const service = ctx.agentPresets.serviceFor(agent, 'compaction')
      assert.ok(service instanceof engine.default, 'The preset must load the packaged engine')
      assert.equal(service.config.auto, false)
      assert.equal(ctx.get('compaction'), undefined)
      assert.equal(ctx.agentPresets.serviceFor(agent, 'toolResultPruner'), undefined)
      assert.equal(ctx.commands.find(agent, 'compact')?.definitionId, '@deepseek-ai/dsh-command-compact')
      assert.match(ctx.commands.find(agent, 'contaxis')?.input?.hint ?? '', /\bcompact\b/u)
      assert.equal((await run('/contaxis status'))?.result.kind, 'success')

      if (seed) {
        const adoption = await engine.readCompactionAdoption(session, seed.checkpointSeq)
        assert.ok(adoption, 'The packed engine must recover the durable adoption')
        assert.equal(adoption.start.data.sourceCommandId, seed.commandId)
        assert.ok(session.surface.nodes.includes(seed.checkpointSeq))
        assert.ok(!session.surface.nodes.includes(seed.originalSeq))
        const [source] = await session.readEvents(seed.originalSeq, seed.originalSeq + 1)
        assert.equal(source?.type, 'tool/result')
        assert.equal(source.data.message.id, seed.originalId)
        assert.equal(source.data.message.content[0]?.type, 'text')
        assert.ok(source.data.message.content[0].text.includes(sourceLine))

        await send(agent, 'Continue from the restored checkpoint.')
        assert.equal(model.requests.length, 1)
        assert.equal(model.requests[0].purpose, undefined)
        assert.ok(model.requests[0].messages.some(({ id }) => id === adoption.checkpoint.data.id))
        return
      }

      const rows = Array.from({ length: 64 }, (_, index) => 'Fixture observation ' + (index + 1) + ' with supporting diagnostic details.')
      rows[30] = sourceLine
      writeFileSync(join(workspace, 'observations.txt'), rows.join('\r\n') + '\r\n')
      model.enqueue(agent, { outcome: 'tool', tool: { name: 'read', arguments: { file_path: 'observations.txt' } } })
      await send(agent, 'Read the historical observations.')
      assert.equal(model.requests.length, 2)
      const original = (await session.readEvents()).find(({ type }) => type === 'tool/result')
      assert.ok(original && original.data.message.isError === false)
      assert.equal(original.data.message.content[0]?.type, 'text')
      const originalText = original.data.message.content[0].text
      assert.ok(originalText.includes(sourceLine))
      assert.ok(model.requests[1].messages.some(({ id }) => id === original.data.message.id))

      const command = await run('/compact')
      assert.equal(command?.result.kind, 'success', command?.result.text)
      const evidence = await session.readEvents()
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

      await ctx.sessions.flush(session)
      const location = (await ctx.sessionPersistence.stat(session.id))?.location
      assert.equal(location?.kind, 'jsonl')
      const artifact = relative(dirname(workspace), location.path)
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
          checkpointSeq: checkpoint.seq,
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

function runSmoke() {
  const tarball = new URL('../.cache/dsh-contaxis.tgz', import.meta.url)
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
      '@deepseek-ai/dsh-command-compact',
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
      execFileSync(process.execPath, [script, phase, root, fixture.href], { cwd: root, env, stdio: 'inherit', timeout: 30_000 })
    }
    process.stdout.write('Packed capacity smoke passed in two processes.\n')
  } finally {
    temp.remove()
  }
}

const [phase, root, fixtureUrl] = process.argv.slice(2)
if (phase === 'write' || phase === 'reopen') await worker(phase, root, fixtureUrl)
else runSmoke()
