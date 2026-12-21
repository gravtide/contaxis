import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const askName = 'ask_user_question'
const presetId = 'packed-memory-preset'
const question = {
  id: 'carrier',
  question: 'Which carrier sheet should the archive use?',
  options: [{ label: 'Graphite stock' }, { label: 'Ivory stock' }],
}
const platform = {
  id: 'platform',
  question: '核对哪些校准环境 🧪？',
  multi_select: true,
  options: [{ label: 'Bench A' }, { label: 'Bench B' }],
}
const custom = '复验东侧探头 🧭'
const answers = (selected, id = question.id) => ({ answers: [{ id, selected }] })
const choices = [
  { name: 'graphite', batch: answers([question.options[0].label]) },
  { name: 'ivory', batch: answers([question.options[1].label]) },
  { name: 'skip', batch: answers([]) },
]
const multi = {
  name: 'multi',
  questions: [question, platform],
  batch: { answers: [{ id: platform.id, selected: ['Bench B', 'Bench A'], custom }, ...answers([]).answers] },
}
const seedValue = '正式使用铜色载片。'
const middleValue = '正式使用云灰载片。'
const correction = (before, after) => '更正：把我之前的要求“' + before + '”改为“' + after + '”。'
const revisionInputs = [seedValue, correction(seedValue, middleValue), correction(middleValue, seedValue)]
const archiveFile = 'supporting-observations.txt'

const body = (message) =>
  message.content
    .filter(({ type }) => type === 'text')
    .map(({ text }) => text)
    .join('\n')

async function compose(ctx, root, workspace, mode) {
  const [
    host,
    engine,
    compact,
    { default: Group },
    { default: Questions },
    { default: Storage },
    json,
    domain,
    { default: LocalFs },
    { default: WorkDir },
    files,
  ] = await Promise.all([
    import('dsh-contaxis'),
    import('dsh-contaxis/engine'),
    import('@deepseek-ai/dsh-command-compact'),
    import('@deepseek-ai/cordis-plugin-group'),
    import('@deepseek-ai/dsh-user-questions'),
    import('@deepseek-ai/dsh-storage'),
    import('@deepseek-ai/dsh-storage-json'),
    import('@deepseek-ai/dsh-storage-domain'),
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-working-directory'),
    import('@deepseek-ai/dsh-tool-fs'),
  ])
  ctx.baseUrl = new URL('./package.json', import.meta.url).href
  await ctx.plugin(Storage)
  await ctx.plugin(json, { root: join(root, 'storage') })
  await ctx.plugin(domain, { backend: 'json' })
  await ctx.plugin(Questions)
  await ctx.plugin(LocalFs, { cwd: workspace })
  await ctx.plugin(WorkDir, { defaultDirectory: workspace })
  await ctx.plugin(files, { read: true, readImage: false, write: false, edit: false, applyPatch: false })

  const fiber = await ctx.plugin(host)
  const { promise, resolve, reject } = Promise.withResolvers()
  const timer = setTimeout(() => reject(new Error('Packed host did not provide contaxisHost')), 5_000)
  const waiter = ctx.inject(['contaxisHost'], () => resolve())
  try {
    await promise
  } finally {
    clearTimeout(timer)
    await waiter.dispose()
  }
  Object.assign(ctx.loader.builtins, { 'memory-group': Group, 'memory-compact': compact })
  const unregister = await ctx.agentPresets.register({
    id: presetId,
    plugins: [
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: { mode, timeout: 1 } },
      {
        id: 'compaction',
        name: 'cordis:memory-group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'engine', name: 'dsh-contaxis/engine', config: { auto: false } },
          { id: 'compact', name: 'cordis:memory-compact' },
        ],
      },
      { id: 'contaxis', name: 'dsh-contaxis/preset', config: { localManagement: true, capacityManagement: true } },
    ],
  })
  return { engine, unregister, fiber }
}

async function scenario(state, name, mode, test) {
  const { root, phase, writerPid, withDshFixture, send } = state
  const resuming = phase === 'reopen' || phase === 'compat-reopen'
  const storage = join(root, 'sessions', name)
  const metadataPath = join(storage, 'fixture.json')
  const seed = resuming ? JSON.parse(readFileSync(metadataPath, 'utf8')) : undefined
  if (seed) assert.equal(seed.pid, writerPid)
  await withDshFixture(async ({ ctx, workspace: fixtureWorkspace, create, resume, model }) => {
    const dataRoot = dirname(fixtureWorkspace)
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    if (seed) {
      const target = join(dataRoot, seed.path)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(storage, seed.path), target)
    }
    const { engine, unregister, fiber } = await compose(ctx, root, workspace, mode)
    const handle = await (seed ? resume(name, presetId) : create(name, presetId))
    const { agent } = handle
    const { session } = agent
    let nextAnswer
    ctx.on('user-questions/request', (request, next) => {
      if (request.agent !== agent || nextAnswer === undefined) return next()
      const reply = nextAnswer
      nextAnswer = undefined
      assert.deepEqual(request.questions.map(({ id }) => id).sort(), reply.answers.map(({ id }) => id).sort())
      return structuredClone(reply)
    })
    try {
      assert.ok(ctx.agentPresets.serviceFor(agent, 'compaction') instanceof engine.default)
      assert.equal(ctx.commands.find(agent, 'compact')?.definitionId, '@deepseek-ai/dsh-command-compact')
      assert.ok(ctx.tools.get(askName, agent), 'Official question tool must be mounted in the preset')
      assert.equal(ctx.tools.get(askName), undefined)
      const turn = (input) => send(agent, input)
      const invoke = async (tool, callId, args, input) => {
        model.enqueue(agent, { outcome: 'tool', tool: { name: tool, callId, arguments: args } })
        await turn(input)
        const request = model.requests.at(-1)
        const result = request.messages.find((message) => message.role === 'tool' && message.toolCallId === callId)
        assert.ok(result && !result.isError, 'Missing successful result for ' + callId)
        return result
      }
      const ask = async (callId, reply, questions = [question]) => {
        nextAnswer = reply
        const result = await invoke(askName, callId, { questions }, 'Please ask me to confirm the archive settings.')
        assert.equal(nextAnswer, undefined)
        return JSON.parse(body(result))
      }
      const pad = async (index) => {
        const rows = Array.from(
          { length: 72 },
          (_, line) => 'Archive scan ' + index + ', row ' + line + ': carrier inventory matches the prepared staging record.'
        )
        writeFileSync(join(workspace, archiveFile), rows.join('\r\n'))
        await invoke('read', 'archive-' + name + '-' + index, { file_path: archiveFile }, 'Inspect the current archive inventory.')
      }
      const compact = async (line, expected = 'success') => {
        const calls = model.requests.length
        const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
        assert.equal(execution?.result.kind, expected, execution?.result.text ?? 'Compaction command missing')
        assert.equal(model.requests.length, calls, 'Compaction must compile locally')
        const log = await session.readEvents()
        if (expected !== 'success') return log.findLast(({ type }) => type === 'compaction/end')
        const summary = log.findLast(({ type }) => type === 'compaction/summary')
        assert.equal(summary?.data.sourceCommandId, execution.commandId)
        assert.equal(summary.data.model, 'contaxis-handoff')
        assert.equal(summary.data.provider, 'local')
        assert.equal(summary.data.llmStreamCall, undefined)
        assert.ok(await engine.readCompactionAdoption(session, summary.seq + 1), 'Fresh adoption must be readable')
        return summary
      }
      const readQuestions = () => {
        const history = ctx.sessionProjections.getProjections(session, ['userQuestions'])
        assert.equal(history.meta.userQuestions?.error, false)
        assert.equal(history.asOfSeq, session.seq - 1)
        return history.values.userQuestions
      }
      const result = await test({ ctx, agent, session, model, ask, pad, compact, turn, readQuestions, engine, seed })
      assert.ok(model.requests.every(({ purpose, outcome }) => purpose === undefined && outcome !== 'overflow'))
      if (!seed) {
        assert.ok(await ctx.sessions.flush(session))
        const location = (await ctx.sessionPersistence.stat(session.id))?.location
        assert.equal(location?.kind, 'jsonl')
        const path = relative(dataRoot, location.path)
        assert.ok(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
        mkdirSync(dirname(join(storage, path)), { recursive: true })
        copyFileSync(location.path, join(storage, path))
        writeFileSync(metadataPath, JSON.stringify({ path, pid: process.pid, ...result }))
      }
      return result
    } finally {
      await handle.dispose()
      await unregister()
      await fiber.dispose()
      assert.equal(ctx.get('contaxisHost'), undefined)
    }
  })
}

function recipe(summary) {
  return JSON.parse(summary.data.rawOutput[0].text)
}

function latestCheckpoint(model) {
  const request = model.requests.at(-1)
  const text = request.messages
    .filter((message) => message.source?.kind === 'compact-checkpoint')
    .map(body)
    .join('\n')
  assert.ok(text, 'The adapter must receive the compacted checkpoint')
  return { text, tokens: request.estimatedInputTokens }
}

async function immediate(state, mode, selection) {
  let result
  await scenario(state, mode + '-' + selection.name, mode, async ({ session, model, ask, pad, compact, turn, readQuestions, engine, seed }) => {
    const stages = []
    const adopted = []
    if (!seed) {
      const payload = await ask('archive-choice', selection.batch, selection.questions)
      assert.deepEqual(payload, selection.batch)
      assert.equal(readQuestions().settled.length, mode === 'timed' ? 1 : 0)
      const log = await session.readEvents()
      const call = log.find(({ type, data }) => type === 'tool/call' && data.callId === 'archive-choice')
      const result = log.find(({ type, data }) => type === 'tool/result' && data.message.toolCallId === 'archive-choice')
      assert.ok(call && result)
      assert.deepEqual(result.sourceEventSeqs, [call.seq])
      assert.deepEqual(JSON.parse(call.data.arguments).questions, selection.questions ?? [question])
      assert.deepEqual(JSON.parse(body(result.data.message)), selection.batch)
      const source = { callSeq: call.seq, resultSeq: result.seq }
      for (const [index, line] of ['/compact', '/contaxis compact'].entries()) {
        await pad(index)
        const summary = await compact(line)
        adopted.push(summary.seq + 1)
        if (!state.baseline && index === 0) {
          const evidence = recipe(summary).sources.find(({ question }) => question?.form === 'immediate')
          assert.equal(evidence?.seq, source.resultSeq)
          assert.equal(evidence.question.callSeq, source.callSeq)
          assert.equal(evidence.question.resultSeq, source.resultSeq)
        }
        await turn('Continue cataloguing the archive.')
        stages.push(latestCheckpoint(model))
        assert.ok(!model.requests.at(-1).messages.some((message) => message.toolCallId === 'archive-choice'))
      }
      assert.equal(model.requests.length, 8)
    } else {
      for (const seq of seed.adopted) assert.ok(await engine.readCompactionAdoption(session, seq))
      await turn('Continue cataloguing the archive.')
      stages.push(latestCheckpoint(model))
      assert.equal(model.requests.length, 1)
    }
    result = stages
    return { adopted }
  })
  return result
}

async function delayed(state, pasted) {
  const answer = choices[0].batch
  const callId = 'delayed-carrier'
  await scenario(state, pasted ? 'pasted' : 'late', 'timed', async ({ ctx, agent, session, model, ask, pad, compact, turn, readQuestions, engine, seed }) => {
    if (!seed) {
      assert.equal((await ask(callId, undefined)).pending, true)
      assert.equal(readQuestions().active[0].callId, callId)
      await pad(0)
      const summary = await compact('/compact')
      const original = (await session.readEvents()).find(({ type, data }) => type === 'tool/result' && data.message.toolCallId === callId)
      assert.ok(summary.data.shadowedSeqs.includes(original.seq))
      assert.equal(model.requests.length, 4)
      return { checkpoint: summary.seq + 1 }
    }
    assert.ok(await engine.readCompactionAdoption(session, seed.checkpoint))
    assert.equal(readQuestions().active[0].callId, callId)
    assert.equal(ctx.userQuestions.answer(agent, callId, choices[1].batch), true)
    assert.equal(readQuestions().settled.length, 0)
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    assert.equal(readQuestions().active[0].callId, callId)
    assert.equal(model.requests.length, 0)
    assert.ok(!(await session.readEvents()).some(({ type, data }) => type === 'user/message' && data.source.kind === 'user-question-reply'))
    const batch = { kind: 'answer_to_pending_question', tool: askName, callId, questions: [question], answers: answer.answers }
    if (pasted) await turn(JSON.stringify(batch))
    else {
      assert.equal(ctx.userQuestions.answer(agent, callId, answer), true)
      await agent.whenIdle()
    }
    const admitted = (await session.readEvents()).findLast(({ type }) => type === 'user/message')
    assert.equal(admitted.data.source.kind, pasted ? 'user' : 'user-question-reply')
    assert.equal(body(admitted.data), JSON.stringify(batch))
    assert.ok(model.requests.at(-1).messages.some(({ id }) => id === admitted.data.id))
    const view = readQuestions()
    assert.equal(view.active.length, pasted ? 1 : 0)
    assert.equal(view.settled.length, pasted ? 0 : 1)
    if (!pasted) assert.equal(ctx.userQuestions.answer(agent, callId, choices[1].batch), false)
    await pad(1)
    const summary = await compact('/contaxis compact', !pasted && state.baseline ? 'error' : 'success')
    if (state.baseline && !pasted) assert.match(summary.data.error, /policy declined to compile/u)
    else {
      assert.ok(summary.data.shadowedSeqs.includes(admitted.seq))
      const published = recipe(summary)
      const entry = published.sources.find(({ seq }) => seq === admitted.seq)
      assert.equal(entry?.role, 'user')
      assert.equal(entry.question?.form, pasted ? undefined : 'late')
      if (!pasted) {
        const earlier = await engine.readCompactionAdoption(session, seed.checkpoint)
        const pending = recipe(earlier.summary).sources.find(({ question }) => question?.form === 'pending')
        assert.equal(entry.question.callSeq, pending?.question.callSeq)
        assert.equal(entry.question.resultSeq, pending.question.resultSeq)
      }
    }
    await turn('Continue reviewing the archive settings.')
    assert.equal(model.requests.length, 4)
    const checkpoint = latestCheckpoint(model)
    if (!state.baseline) {
      if (pasted) assert.doesNotMatch(checkpoint.text, /late user reply/u)
      else assert.match(checkpoint.text, /late user reply #\d+\/0/u)
    }
    report({ scenario: pasted ? 'pasted' : 'late', pending: view.active.length, settled: view.settled.length, input: checkpoint.tokens })
  })
}

async function revisions(state, cuts) {
  await scenario(state, 'revision-' + cuts.join('-'), 'legacy', async ({ session, model, pad, compact, turn, engine, seed }) => {
    const adopted = []
    if (!seed) {
      for (const [index, input] of revisionInputs.entries()) {
        await turn(input)
        await pad(index)
        if (cuts.includes(index + 1)) adopted.push((await compact('/compact')).seq + 1)
      }
      assert.equal(model.requests.length, revisionInputs.length * 3)
    } else {
      for (const seq of seed.adopted) assert.ok(await engine.readCompactionAdoption(session, seq))
      await turn('Continue with the confirmed carrier sheet.')
      assert.equal(model.requests.length, 1)
      const log = await session.readEvents()
      const seqs = revisionInputs.map(
        (input) => log.find(({ type, data }) => type === 'user/message' && data.source.kind === 'user' && body(data) === input).seq
      )
      const current = log.findLast(({ type }) => type === 'compaction/summary')
      const manifest = recipe(current)
      const expected = [
        [seqs[0], seqs[1]],
        [seqs[1], seqs[2]],
      ]
      assert.deepEqual(
        manifest.revisions.map(({ previous, current }) => [previous.seq, current.seq]),
        state.baseline ? expected.slice(0, 1) : expected
      )
      const { text, tokens } = latestCheckpoint(model)
      assert.ok(text.includes(seedValue))
      if (!state.baseline) {
        const last = manifest.revisions.at(-1).current
        const original = log[last.seq]
        const block = original.data.content[last.block]
        assert.equal(Array.from(block.text).slice(last.start, last.end).join(''), seedValue)
        assert.equal(
          manifest.effects.some(({ status, value }) => status === 'current' && value.seq === seqs[2]),
          true
        )
        assert.equal(
          manifest.effects.some(({ status, value }) => status === 'superseded' && value.seq === seqs[1]),
          true
        )
        const headline = text.split('\n').find((line) => line.startsWith('User #' + seqs[2] + '/0'))
        assert.match(headline ?? '', /confirmed value/u)
        assert.doesNotMatch(headline, /unverified/u)
      }
      report({ scenario: 'revision', cuts, edges: manifest.revisions.length, input: tokens })
    }
    return { adopted }
  })
}

async function previousArtifact(state) {
  const phrase = 'Keep the raw pressure observations until independent review.'
  await scenario(state, 'previous-handoff', 'legacy', async ({ session, model, pad, compact, turn, engine, seed }) => {
    if (!seed) {
      await turn(phrase)
      await pad(0)
      const summary = await compact('/compact')
      assert.equal(recipe(summary).schema, 'contaxis-handoff/3')
      return { checkpoint: summary.seq + 1 }
    }
    const before = await engine.readCompactionAdoption(session, seed.checkpoint)
    assert.ok(before)
    const older = recipe(before.summary)
    assert.equal(older.schema, 'contaxis-handoff/3')
    await pad(1)
    const summary = await compact('/contaxis compact')
    assert.ok(summary.data.shadowedSeqs.includes(seed.checkpoint), 'The candidate must extract the previous checkpoint')
    const adopted = recipe(summary)
    assert.ok(older.sources.every(({ seq, block }) => adopted.sources.some((source) => source.seq === seq && source.block === block)))
    await turn('Continue with the independent review.')
    assert.equal(model.requests.length, 3)
    assert.ok(latestCheckpoint(model).text.includes(phrase))
    report({ scenario: 'm3-compatibility', previous: older.schema, adopted: adopted.schema })
  })
}

function report(record) {
  process.stdout.write(JSON.stringify(record) + '\n')
}

async function worker(root, fixtureUrl, phase, baseline, writerPid) {
  if (phase === 'reopen' || phase === 'compat-reopen') assert.notEqual(writerPid, process.pid)
  const state = { root, phase, baseline, writerPid, ...(await import(fixtureUrl)) }
  if (phase === 'compat-write' || phase === 'compat-reopen') {
    await previousArtifact(state)
    return
  }
  for (const mode of ['legacy', 'timed']) {
    const runs = []
    for (const selection of [...choices, ...(mode === 'timed' ? [multi] : [])]) runs.push(await immediate(state, mode, selection))
    for (const [stage, { tokens }] of runs[0].entries()) {
      const texts = runs.slice(0, choices.length).map((run) => run[stage].text)
      assert.equal(new Set(texts).size, baseline ? 1 : choices.length, 'Answer selection must change actual delivered checkpoint text')
      if (!baseline) {
        for (const [index, text] of texts.entries()) {
          const matching = text.split('\n').filter((line) => line.includes(question.question))
          assert.equal(matching.length, 1)
          const [record] = matching
          assert.match(record, /^Question #\d+ .*model asked/u)
          if (index === 2) assert.match(record, /user skipped this question/u)
          else {
            assert.ok(record.includes('user selected ["' + question.options[index].label + '"'))
            assert.ok(!record.includes(question.options[1 - index].label))
          }
        }
        if (mode === 'timed') {
          const { text } = runs.at(-1)[stage]
          const row = text.split('\n').find((line) => line.includes(platform.question))
          assert.ok(row?.includes('user selected ["Bench B", "Bench A"]'))
          assert.ok(row.includes('user supplied ' + JSON.stringify(custom)))
          assert.match(text.split('\n').find((line) => line.includes(question.question)) ?? '', /user skipped this question/u)
        }
      }
      report({
        scenario: 'immediate',
        mode,
        phase,
        stage: stage + 1,
        distinct: new Set(texts).size,
        input: [tokens, ...runs.slice(1).map((run) => run[stage].tokens)],
      })
    }
  }
  await delayed(state, false)
  await delayed(state, true)
  for (const cuts of [[3], [1, 3], [2, 3]]) await revisions(state, cuts)
}

function installConsumer(root, tarball, env) {
  const fixture = new URL('../test/support/dsh-fixture.ts', import.meta.url)
  const hostModules = fileURLToPath(new URL('../node_modules/', import.meta.url))
  mkdirSync(root, { recursive: true })
  copyFileSync(tarball, join(root, 'bundle.tgz'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: { 'dsh-contaxis': 'file:bundle.tgz' } }))
  execSync('npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund --no-package-lock', { cwd: root, env, stdio: 'inherit' })
  const packed = JSON.parse(readFileSync(join(root, 'node_modules', 'dsh-contaxis', 'package.json'), 'utf8'))
  for (const entry of ['.', './preset', './engine']) assert.ok(packed.exports?.[entry], 'Missing packed export: ' + entry)
  // Both the host fixture and packed peers resolve from the same pnpm tree.
  const scope = '@deepseek-ai'
  const source = join(hostModules, scope)
  const target = join(root, 'node_modules', scope)
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source)) symlinkSync(realpathSync(join(source, name)), join(target, name), 'junction')

  const fixturePath = join(root, 'dsh-fixture.ts')
  copyFileSync(fixture, fixturePath)
  const script = join(root, 'memory-smoke.mjs')
  copyFileSync(fileURLToPath(import.meta.url), script)
  return (dataRoot, phase, baseline, pid = 0) =>
    execFileSync(process.execPath, [script, '--worker', dataRoot, pathToFileURL(fixturePath).href, phase, String(baseline), String(pid)], {
      cwd: root,
      env,
      stdio: 'inherit',
      timeout: 60_000,
      windowsHide: true,
    })
}

function runSmoke(args) {
  const baseline = args[0] === '--m3-baseline'
  const previous = args[0] === '--previous-m3'
  const files = args.slice(baseline ? 1 : previous ? 2 : 0)
  assert.ok(files.length <= 1 && (!previous || args[1]), 'Usage: node scripts/memory-smoke.mjs [--m3-baseline | --previous-m3 old-tarball] [local-tarball]')
  const tarball = files[0] ?? new URL('../.cache/dsh-contaxis.tgz', import.meta.url)
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'contaxis-memory-smoke-'))
  const root = scratch.path
  const env = { ...process.env, DSH_HOME: join(root, 'home'), TMP: root, TEMP: root, TMPDIR: root }
  for (const key of ['NODE_OPTIONS', 'NODE_PATH']) delete env[key]
  const run = installConsumer(join(root, 'consumer'), tarball, env)
  const creator = (dataRoot, name) => JSON.parse(readFileSync(join(dataRoot, 'sessions', name, 'fixture.json'), 'utf8')).pid
  run(root, 'write', baseline)
  run(root, 'reopen', baseline, creator(root, 'late'))
  if (previous) {
    const older = installConsumer(join(root, 'm3-consumer'), args[1], env)
    const migration = join(root, 'migration')
    older(migration, 'compat-write', true)
    run(migration, 'compat-reopen', false, creator(migration, 'previous-handoff'))
  }
  process.stdout.write('Packed memory smoke passed across fresh processes.\n')
}

const args = process.argv.slice(2)
if (args[0] === '--worker') {
  const [, root, fixtureUrl, phase, baseline, writerPid] = args
  await worker(root, fixtureUrl, phase, baseline === 'true', Number(writerPid))
} else runSmoke(args)
