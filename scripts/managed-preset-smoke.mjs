import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { PACKAGE_NAME, PACKAGE_VERSION, PRESET_ID, PRESET_ROW_ID, STANDARD_PATCH_SHA256 } from './managed-preset.mjs'

const generatorScript = fileURLToPath(new URL('./managed-preset.mjs', import.meta.url))

// The exact standard.patch.yml shipped in @deepseek-ai/dsh-web-app 0.3.0-rc.3.
// The assertions below pin its bytes before using it as the deterministic fixture.
const STANDARD_PATCH = `# Agent preset standard: one ${'`'}@deepseek-ai/dsh-agent-preset${'`'} declaration inserted
# after the web patch. Edits saved from the Web editor override this row's
# ${'`'}config.plugins${'`'} by id from the profile patch.
- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a coding agent powered by the {{model}} model.
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 65536
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
          - id: tool-jobs
            name: '@deepseek-ai/dsh-tool-jobs'
          - id: tool-schedule
            name: '@deepseek-ai/dsh-tool-schedule'
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              customSkillDirs:
                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
          - id: tool-skill
            name: '@deepseek-ai/dsh-tool-skill'
          - id: command-goal
            name: '@deepseek-ai/dsh-command-goal'
          - id: tool-goal
            name: '@deepseek-ai/dsh-tool-goal'
          - id: planning
            name: cordis:group
            group: true
            isolate:
              planMode: true
            config:
              - id: plan-mode
                name: '@deepseek-ai/dsh-plan-mode'
                config:
                  section: |
                    You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.

                    Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.

                    The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.

                    Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.

                    Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.

                    When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
          - id: delegation
            name: cordis:group
            group: true
            isolate:
              workflowEngine: true
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
                config:
                  interrupt: false
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
                config:
                  provider: spawn
                  toolName: subagent
                  modelSelection: true
                  modelDiscovery: true
              - id: tool-subagent-fork
                name: '@deepseek-ai/dsh-tool-subagent'
                config:
                  provider: fork
                  toolName: subagent_fork
              - id: workflow-ptc
                name: '@deepseek-ai/dsh-workflow-ptc'
                config:
                  provider: spawn
              - id: tool-workflow
                name: '@deepseek-ai/dsh-tool-workflow'
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          - id: tool-web
            name: '@deepseek-ai/dsh-tool-web'
            config:
              fetch: true
              searchTimeoutMs: 60000
          - id: tool-cordis
            name: '@deepseek-ai/dsh-tool-cordis'
          - id: present
            name: '@deepseek-ai/dsh-tool-present'
          - id: tool-document
            name: '@deepseek-ai/dsh-tool-document'
          - id: tool-plugin-manager
            name: '@deepseek-ai/dsh-plugin-manager/tools'
            disabled: !!js "!ctx.get('profileContext')"
          - id: tool-plugin-market
            name: '@deepseek-ai/dsh-plugin-market/tools'
            disabled: true
`

const roots = []

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'contaxis-managed-preset-'))
  roots.push(root)
  mkdirSync(join(root, 'scripts'))
  copyFileSync(generatorScript, join(root, 'scripts', 'managed-preset.mjs'))
  return root
}

function runGenerator(root, args = [], input) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'managed-preset.mjs'), ...args], {
    cwd: tmpdir(),
    encoding: 'utf8',
    input,
  })
}

function succeeded(result, label) {
  assert.equal(result.status, 0, `${label}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
}

function collectJsExpressions(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectJsExpressions(item, found)
  } else if (value && typeof value === 'object') {
    if (typeof value.__jsExpr === 'string') found.push(value.__jsExpr)
    else for (const item of Object.values(value)) collectJsExpressions(item, found)
  }
  return found
}

function walkRows(rows, visit) {
  for (const row of rows) {
    visit(row)
    if (row.group && Array.isArray(row.config)) walkRows(row.config, visit)
  }
}

const fixtureDigest = createHash('sha256').update(STANDARD_PATCH, 'utf8').digest('hex')
assert.equal(fixtureDigest, STANDARD_PATCH_SHA256, 'The embedded DSH 0.3.0-rc.3 Standard fixture changed')
assert.equal(Buffer.byteLength(STANDARD_PATCH, 'utf8'), 7247)

try {
  const root = workspace()
  const output = join(root, '.cache', 'contaxis-managed')
  const source = join(root, 'standard.patch.yml')
  writeFileSync(source, STANDARD_PATCH)

  const first = runGenerator(root, [], STANDARD_PATCH)
  succeeded(first, 'stdin generation')
  assert.deepEqual(readdirSync(output).sort(), ['cordis.patch.yml', 'package.json'])
  const patchBytes = readFileSync(join(output, 'cordis.patch.yml'))
  const manifestBytes = readFileSync(join(output, 'package.json'))
  const patchText = patchBytes.toString('utf8')
  const manifestText = manifestBytes.toString('utf8')

  assert.deepEqual(JSON.parse(manifestText), {
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    private: true,
    type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  assert.equal(manifestText, JSON.stringify(JSON.parse(manifestText), null, 2) + '\n')

  const originalPatches = loadOverlayPatches('managed-preset-smoke', source)
  const generatedPatches = loadOverlayPatches('managed-preset-smoke', join(output, 'cordis.patch.yml'))
  assert.equal(originalPatches.length, 1)
  assert.equal(generatedPatches.length, 1)
  assert.deepEqual(Object.keys(generatedPatches[0]), ['insert'])
  assert.equal(originalPatches[0].insert.length, 1)
  assert.equal(generatedPatches[0].insert.length, 1)

  const originalDeclaration = originalPatches[0].insert[0]
  const generatedDeclaration = generatedPatches[0].insert[0]
  assert.equal(generatedDeclaration.id, PRESET_ROW_ID)
  assert.equal(generatedDeclaration.name, originalDeclaration.name)
  assert.equal(generatedDeclaration.config.id, PRESET_ID)
  assert.equal(generatedDeclaration.config.name, 'Contaxis Managed')
  assert.equal(generatedDeclaration.config.order, originalDeclaration.config.order)
  assert.equal('description' in generatedDeclaration.config, 'description' in originalDeclaration.config)
  assert.deepEqual(Object.keys(generatedDeclaration.config), ['id', 'name', 'order', 'plugins'])

  const originalPlugins = originalDeclaration.config.plugins
  const originalCompaction = originalPlugins.find((row) => row.id === 'compaction')
  assert.ok(originalCompaction, 'The Standard fixture must contain the compaction group')
  assert.deepEqual(originalCompaction.isolate, { compaction: true, toolResultPruner: true })

  const expectedPlugins = structuredClone(originalPlugins)
  const expectedCompaction = expectedPlugins.find((row) => row.id === 'compaction')
  expectedCompaction.config = expectedCompaction.config.flatMap((row) => {
    if (row.id === 'compaction-basic') return [{ ...row, name: 'dsh-contaxis/engine', config: { auto: false } }]
    if (row.id === 'tool-result-pruner') return []
    return [row]
  })
  expectedPlugins.push({
    id: 'contaxis',
    name: 'dsh-contaxis/preset',
    config: { localManagement: true, capacityManagement: true },
  })
  assert.deepEqual(generatedDeclaration.config.plugins, expectedPlugins, 'Only the ruled-out rows may change')

  const generatedCompaction = generatedDeclaration.config.plugins.find((row) => row.id === 'compaction')
  assert.equal(generatedCompaction.name, 'cordis:group')
  assert.equal(generatedCompaction.group, true)
  assert.deepEqual(generatedCompaction.isolate, { compaction: true, toolResultPruner: true })
  assert.deepEqual(
    generatedCompaction.config.map((row) => row.id),
    ['compaction-basic', 'command-compact']
  )
  const engine = generatedCompaction.config[0]
  assert.equal(engine.name, 'dsh-contaxis/engine')
  assert.deepEqual(engine.config, { auto: false })
  assert.equal(generatedCompaction.config[1].name, '@deepseek-ai/dsh-command-compact')

  const rows = []
  walkRows(generatedDeclaration.config.plugins, (row) => rows.push(row))
  assert.equal(rows.filter((row) => row.name === 'dsh-contaxis/engine').length, 1)
  assert.equal(rows.filter((row) => row.name === 'dsh-contaxis/preset').length, 1)
  assert.equal(
    rows.some((row) => row.id === 'tool-result-pruner'),
    false
  )
  assert.equal(
    rows.some((row) => row.name === '@deepseek-ai/dsh-compaction-tool-result-pruner'),
    false
  )
  assert.equal(
    rows.some((row) => row.name === '@deepseek-ai/dsh-compaction-basic'),
    false
  )
  const added = generatedDeclaration.config.plugins.at(-1)
  assert.deepEqual(added, {
    id: 'contaxis',
    name: 'dsh-contaxis/preset',
    config: { localManagement: true, capacityManagement: true },
  })

  assert.deepEqual(
    collectJsExpressions(generatedDeclaration.config.plugins).sort(),
    collectJsExpressions(originalPlugins).sort(),
    'Loader expressions must remain inert AST values'
  )
  assert.equal((patchText.match(/!!js\b/g) ?? []).length, (STANDARD_PATCH.match(/!!js\b/g) ?? []).length, 'The serialized patch must keep every !!js scalar')
  const expressionLines = (text) => text.split('\n').filter((line) => line.includes('!!js'))
  assert.deepEqual(expressionLines(patchText), expressionLines(STANDARD_PATCH))

  const again = runGenerator(root, [source])
  succeeded(again, 'idempotent path generation')
  assert.match(again.stdout, /already up to date/u)
  assert.deepEqual(readFileSync(join(output, 'cordis.patch.yml')), patchBytes)
  assert.deepEqual(readFileSync(join(output, 'package.json')), manifestBytes)
  assert.deepEqual(readdirSync(output).sort(), ['cordis.patch.yml', 'package.json'])

  const crlfRoot = workspace()
  const crlf = runGenerator(crlfRoot, [], STANDARD_PATCH.replaceAll('\n', '\r\n'))
  succeeded(crlf, 'CRLF transport variant')
  assert.deepEqual(readFileSync(join(crlfRoot, '.cache', 'contaxis-managed', 'cordis.patch.yml')), patchBytes)

  const help = runGenerator(root, ['--help'])
  succeeded(help, 'help')
  assert.match(help.stdout, /^Usage: node scripts\/managed-preset\.mjs/u)
  assert.notEqual(runGenerator(root, ['one', 'two']).status, 0)

  const rejectedRoot = workspace()
  const rejects = [
    ['malformed YAML', '[\n'],
    ['empty composition', '[]\n'],
    ['truncated source', STANDARD_PATCH.slice(0, 200)],
    [
      'duplicate plugin id',
      STANDARD_PATCH.replace('          - id: tool-fs\n', "          - id: tool-fs\n            name: '@deepseek-ai/dsh-tool-fs'\n          - id: tool-fs\n"),
    ],
    [
      'duplicate compaction group id',
      STANDARD_PATCH.replace(
        '          - id: compaction\n',
        '          - id: compaction\n            name: cordis:group\n            group: true\n            config: []\n          - id: compaction\n'
      ),
    ],
    [
      'unconfirmed plugin shape',
      STANDARD_PATCH.replace(
        "                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'",
        "                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'\n                disabled: true"
      ),
    ],
  ]
  for (const [label, input] of rejects) {
    const result = runGenerator(rejectedRoot, [], input)
    assert.notEqual(result.status, 0, label)
    assert.match(result.stderr, /managed-preset: refusing Standard patch/u, label)
    assert.equal(existsSync(join(rejectedRoot, '.cache', 'contaxis-managed')), false, label)
  }

  const userFileRoot = workspace()
  const userFileOutput = join(userFileRoot, '.cache', 'contaxis-managed')
  mkdirSync(userFileOutput, { recursive: true })
  writeFileSync(join(userFileOutput, 'keep.txt'), 'user-owned\n')
  const userFileRun = runGenerator(userFileRoot, [], STANDARD_PATCH)
  assert.notEqual(userFileRun.status, 0)
  assert.match(userFileRun.stderr, /refusing to overwrite/u)
  assert.deepEqual(readdirSync(userFileOutput), ['keep.txt'])
  assert.equal(readFileSync(join(userFileOutput, 'keep.txt'), 'utf8'), 'user-owned\n')

  const conflictingFileRoot = workspace()
  const conflictingFileOutput = join(conflictingFileRoot, '.cache', 'contaxis-managed')
  mkdirSync(conflictingFileOutput, { recursive: true })
  writeFileSync(join(conflictingFileOutput, 'package.json'), '{"user":true}\n')
  const conflictingRun = runGenerator(conflictingFileRoot, [], STANDARD_PATCH)
  assert.notEqual(conflictingRun.status, 0)
  assert.match(conflictingRun.stderr, /refusing to overwrite/u)
  assert.deepEqual(readdirSync(conflictingFileOutput), ['package.json'])
  assert.equal(readFileSync(join(conflictingFileOutput, 'package.json'), 'utf8'), '{"user":true}\n')

  const cacheFileRoot = workspace()
  writeFileSync(join(cacheFileRoot, '.cache'), 'not a directory\n')
  const cacheFileRun = runGenerator(cacheFileRoot, [], STANDARD_PATCH)
  assert.notEqual(cacheFileRun.status, 0)
  assert.equal(readFileSync(join(cacheFileRoot, '.cache'), 'utf8'), 'not a directory\n')

  const targetFileRoot = workspace()
  const targetFile = join(targetFileRoot, '.cache', 'contaxis-managed')
  mkdirSync(join(targetFileRoot, '.cache'))
  writeFileSync(targetFile, 'user-owned target\n')
  const targetFileRun = runGenerator(targetFileRoot, [], STANDARD_PATCH)
  assert.notEqual(targetFileRun.status, 0)
  assert.equal(readFileSync(targetFile, 'utf8'), 'user-owned target\n')

  const emptyTargetRoot = workspace()
  const emptyTarget = join(emptyTargetRoot, '.cache', 'contaxis-managed')
  mkdirSync(emptyTarget, { recursive: true })
  succeeded(runGenerator(emptyTargetRoot, [], STANDARD_PATCH), 'empty target generation')
  assert.deepEqual(readdirSync(emptyTarget).sort(), ['cordis.patch.yml', 'package.json'])
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

process.stdout.write('managed-preset smoke: ok\n')
