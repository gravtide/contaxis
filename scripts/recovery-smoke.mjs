import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const presetId = 'packed-recovery-preset'
const sessionId = 'packed-recovery'
const alternateFile = 'probe/relay.log'
const diskVersion = 9000

async function compose(ctx, root, workspace, questionDirectory) {
  const [host, engine, { default: Group }, { default: LocalFileSystem }, { default: WorkingDirectory }, toolFs] = await Promise.all([
    import('dsh-contaxis'),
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

  ctx.loader.builtins['smoke-group'] = Group
  const questionPlugins = []
  const compactionPlugins = [{ id: 'engine', name: 'dsh-contaxis/engine', config: { auto: false } }]
  if (questionDirectory) {
    const [storage, json, domain, questions, compact] = await Promise.all([
      import('@deepseek-ai/dsh-storage'),
      import('@deepseek-ai/dsh-storage-json'),
      import('@deepseek-ai/dsh-storage-domain'),
      import('@deepseek-ai/dsh-user-questions'),
      import('@deepseek-ai/dsh-command-compact'),
    ])
    await ctx.plugin(storage.default)
    await ctx.plugin(json, { root: join(questionDirectory, 'question-storage') })
    await ctx.plugin(domain, { backend: 'json' })
    await ctx.plugin(questions.default)
    ctx.loader.builtins['smoke-compact'] = compact
    compactionPlugins.push({ id: 'compact', name: 'cordis:smoke-compact' })
    questionPlugins.push({ id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: { mode: 'timed', timeout: 1 } })
  }
  const unregister = await ctx.agentPresets.register({
    id: presetId,
    plugins: [
      ...questionPlugins,
      {
        id: 'compaction',
        name: 'cordis:smoke-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: compactionPlugins,
      },
      { id: 'contaxis', name: 'dsh-contaxis/preset', config: { localManagement: true, capacityManagement: true } },
    ],
  })
  return { engine, presetId, unregister, hostFiber }
}

async function worker(root, phase, baseline) {
  const { withDshFixture } = await import('./dsh-fixture.ts')
  const { recordFile, record, row, query, paraphrase, assertRows, occurrences, originalRead, pairedRead, assertExcerpt, ordinaryTurn, toolResults } =
    await import('./recovery-fixture.ts')
  const workspace = join(root, 'workspace')
  const metadataPath = join(root, 'session.json')
  const artifactPath = join(root, 'session.jsonl')
  await withDshFixture(async ({ ctx, model, workspace: fixtureWorkspace, create, resume }) => {
    const seed = phase === 'reopen' ? JSON.parse(readFileSync(metadataPath, 'utf8')) : undefined
    if (seed) {
      assert.notEqual(seed.pid, process.pid)
      const restored = join(dirname(fixtureWorkspace), seed.artifact)
      mkdirSync(dirname(restored), { recursive: true })
      copyFileSync(artifactPath, restored)
      writeFileSync(join(workspace, recordFile), record(diskVersion))
    } else {
      mkdirSync(workspace, { recursive: true })
      writeFileSync(join(workspace, recordFile), record())
    }
    const { engine, unregister, hostFiber } = await compose(ctx, root, workspace)
    const { agent, dispose } = await (seed ? resume : create)(sessionId, presetId)
    try {
      assert.ok(ctx.agentPresets.serviceFor(agent, 'compaction') instanceof engine.default)
      const { session } = agent
      const turn = (prompt) => ordinaryTurn(model, agent, prompt)
      const observed = []
      const check = async (subject, request, source, file, lines, absent) => {
        const { messages } = request
        const result = pairedRead(messages, source, file)
        const visible = new Set(subject.session.surface.nodes)
        const output = (await toolResults(subject)).find((event) => visible.has(event.seq) && event.data.message.id === result.id)
        assert.ok(output, 'Expected a visible persisted result for the original message')
        assert.deepEqual(result, output.data.message, 'The adapter input must match the persisted result')
        const receipt = ctx.contaxisHost.read(subject.session).presented.get(output.seq)
        assert.ok(receipt, 'The normally returned request must confirm presentation of the persisted result')
        const [reply] = await subject.session.readEvents(receipt.replySeq, receipt.replySeq + 1)
        assert.equal(reply?.type, 'assistant/message', 'Presentation must point to a persisted assistant reply')
        for (const line of absent) assert.equal(occurrences(messages, row(line)), 0)
        observed.push({
          source: source.seq,
          output: output.seq,
          reply: receipt.replySeq,
          toolCallId: result.toolCallId,
          copies: Object.fromEntries([...lines, 32].map((line) => [line, occurrences([result], row(line))])),
          tokens: request.estimatedInputTokens,
        })
        if (baseline) {
          for (const line of lines) assert.equal(occurrences(messages, row(line)), 0, 'Unexpected baseline recovery for line ' + line)
        } else assertRows(messages, result, lines)
      }

      if (seed) {
        const source = (await toolResults(agent)).find(({ seq }) => seq === seed.source)
        assert.ok(source && source.data.message.id === seed.id)
        assert.equal(readFileSync(join(workspace, recordFile), 'utf8'), record(diskVersion))
        const before = (await toolResults(agent)).length
        const repeated = await turn(query(16))
        await check(agent, repeated, source, recordFile, [16], [15, 17, 18])
        assert.equal((await toolResults(agent)).length, before, 'Cold reopen must reuse the same retained line')
        const expanded = await turn(query(18))
        await check(agent, expanded, source, recordFile, [16, 18], [15, 17])
        assert.equal(occurrences(expanded.messages, row(18, diskVersion)), 0)
        assertRows(expanded.messages, pairedRead(expanded.messages, source), [32])
      } else {
        const source = await originalRead(model, agent)
        const excerpt = await turn('继续处理。')
        assertExcerpt(excerpt.messages, source)
        const supplied = await turn(query(32))
        assertExcerpt(supplied.messages, source)
        const before = (await toolResults(agent)).length
        const first = await turn(query(16))
        await check(agent, first, source, recordFile, [16], [15, 17, 18])
        const afterFirst = (await toolResults(agent)).length
        assert.equal(afterFirst - before, baseline ? 0 : 1)
        const repeated = await turn(query(16))
        await check(agent, repeated, source, recordFile, [16], [15, 17, 18])
        assert.equal((await toolResults(agent)).length, afterFirst, 'A covered request must avoid a duplicate write')
        assertRows(repeated.messages, pairedRead(repeated.messages, source), [32])

        assert.ok(await ctx.sessions.flush(session))
        const location = (await ctx.sessionPersistence.stat(session.id))?.location
        assert.equal(location?.kind, 'jsonl')
        const artifact = relative(dirname(fixtureWorkspace), location.path)
        assert.ok(!isAbsolute(artifact) && artifact !== '..' && !artifact.startsWith('..' + sep))
        copyFileSync(location.path, artifactPath)
        writeFileSync(metadataPath, JSON.stringify({ pid: process.pid, artifact, source: source.seq, id: source.data.message.id }))

        const independent = await create('packed-rephrased', presetId)
        try {
          const alternate = independent.agent
          mkdirSync(dirname(join(workspace, alternateFile)), { recursive: true })
          writeFileSync(join(workspace, alternateFile), record())
          const firstRead = await originalRead(model, alternate, alternateFile)
          const reduced = await ordinaryTurn(model, alternate, 'Continue reviewing the diagnostic report.')
          assertExcerpt(reduced.messages, firstRead, alternateFile)
          const rephrased = await ordinaryTurn(model, alternate, paraphrase(16, alternateFile))
          await check(alternate, rephrased, firstRead, alternateFile, [16], [15, 17, 18])
        } finally {
          await independent.dispose()
        }
      }
      const auxiliaryCalls = model.requests.filter(({ purpose }) => purpose !== undefined).length
      assert.equal(auxiliaryCalls, 0)
      process.stdout.write(JSON.stringify({ phase, pid: process.pid, observed, calls: model.requests.length, auxiliaryCalls }) + '\n')
    } finally {
      await dispose()
      await unregister()
      await hostFiber.dispose()
    }
  })
}

function runSmoke(args) {
  const flags = ['--m4a-baseline', '--b1-baseline', '--b2']
  const mode = flags.includes(args[0]) ? args.shift() : '--b1'
  const [tarball = new URL('../.cache/dsh-contaxis.tgz', import.meta.url), extra] = args
  assert.equal(extra, undefined, 'Usage: node scripts/recovery-smoke.mjs [--m4a-baseline | --b1-baseline | --b2] [local-tarball]')
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'contaxis-recovery-smoke-'))
  const root = scratch.path
  const env = { ...process.env, DSH_HOME: join(root, 'home'), TMP: root, TEMP: root, TMPDIR: root }
  for (const key of ['NODE_OPTIONS', 'NODE_PATH']) delete env[key]
  copyFileSync(tarball, join(root, 'bundle.tgz'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: { 'dsh-contaxis': 'file:bundle.tgz' } }))
  execSync('npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund --no-package-lock --cache .npm-cache', {
    cwd: root,
    env: { ...env, npm_config_update_notifier: 'false' },
    stdio: 'inherit',
  })
  const peerRoot = fileURLToPath(new URL('../node_modules/@deepseek-ai/', import.meta.url))
  const installed = join(root, 'node_modules', '@deepseek-ai')
  mkdirSync(installed, { recursive: true })
  for (const packageName of readdirSync(peerRoot)) symlinkSync(realpathSync(join(peerRoot, packageName)), join(installed, packageName), 'junction')
  for (const name of ['dsh-fixture.ts', 'recovery-fixture.ts']) copyFileSync(new URL('../test/support/' + name, import.meta.url), join(root, name))
  if (mode === '--b2' || mode === '--b1-baseline') {
    copyFileSync(new URL('continuity-smoke.mjs', import.meta.url), join(root, 'continuity-smoke.mjs'))
    copyFileSync(new URL('../test/support/continuity-fixture.ts', import.meta.url), join(root, 'continuity-fixture.ts'))
  }
  const script = join(root, 'recovery-smoke.mjs')
  copyFileSync(fileURLToPath(import.meta.url), script)
  for (const phase of ['write', 'reopen']) {
    execFileSync(process.execPath, [script, '--worker', root, phase, mode], {
      cwd: root,
      env,
      stdio: 'inherit',
      timeout: 60_000,
      windowsHide: true,
    })
  }
  const checked = {
    '--m4a-baseline': 'Packed M4-A recovery gaps confirmed',
    '--b1-baseline': 'Packed B1 continuity gaps confirmed',
    '--b1': 'Packed recovery smoke passed',
    '--b2': 'Packed recovery and continuity smoke passed',
  }
  process.stdout.write(checked[mode] + ' across fresh processes.\n')
}

const args = process.argv.slice(2)
if (args[0] === '--worker') {
  const [, root, phase, mode] = args
  await worker(root, phase, mode === '--m4a-baseline')
  if (mode === '--b2' || mode === '--b1-baseline') {
    const { runContinuitySmoke } = await import('./continuity-smoke.mjs')
    await runContinuitySmoke(root, phase, mode === '--b1-baseline', compose)
  }
} else runSmoke(args)
