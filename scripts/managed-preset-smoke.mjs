import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluatePluginCompatibility, getDshRuntimeVersion, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { PACKAGE_NAME, PACKAGE_VERSION, PRESET_ID, PRESET_ROW_ID, STANDARD_PATCH_SHA256 } from './managed-preset.mjs'

const USAGE = 'Usage: node scripts/managed-preset-smoke.mjs <path/to/standard.patch.yml>\n'
const sampleArgs = process.argv.slice(2)
if (sampleArgs.length !== 1) {
  process.stderr.write(USAGE)
  process.exit(1)
}

// The caller supplies the real DSH 0.3.0-rc.3 Standard patch. Read it without
// writing to that path and pin its identity before copying it into temp workspaces.
const STANDARD_PATCH = readFileSync(sampleArgs[0], 'utf8').replaceAll('\r\n', '\n')
assert.equal(
  createHash('sha256').update(STANDARD_PATCH, 'utf8').digest('hex'),
  STANDARD_PATCH_SHA256,
  'The supplied file is not the verified DSH 0.3.0-rc.3 Standard patch'
)
assert.equal(Buffer.byteLength(STANDARD_PATCH, 'utf8'), 7247)

const generatorScript = fileURLToPath(new URL('./managed-preset.mjs', import.meta.url))
const roots = []

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'contaxis-managed-preset-'))
  roots.push(root)
  mkdirSync(join(root, 'scripts'))
  copyFileSync(generatorScript, join(root, 'scripts', 'managed-preset.mjs'))
  return root
}

function outputDirectory(root) {
  return join(root, '.cache', 'contaxis-managed')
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

function failed(result, label, pattern) {
  assert.notEqual(result.status, 0, label)
  if (pattern !== undefined) assert.match(result.stderr, pattern, label)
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

try {
  const root = workspace()
  const output = outputDirectory(root)
  const source = join(root, 'standard.patch.yml')
  writeFileSync(source, STANDARD_PATCH)

  succeeded(runGenerator(root, [], STANDARD_PATCH), 'stdin generation')
  assert.deepEqual(readdirSync(output).sort(), ['cordis.patch.yml', 'package.json'])
  const patchBytes = readFileSync(join(output, 'cordis.patch.yml'))
  const manifestBytes = readFileSync(join(output, 'package.json'))
  const patchText = patchBytes.toString('utf8')
  const manifestText = manifestBytes.toString('utf8')

  const manifest = JSON.parse(manifestText)
  assert.deepEqual(manifest, {
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    private: true,
    type: 'module',
    engines: { dsh: '0.3.0-rc.3' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  assert.equal(manifest.engines.dsh, '0.3.0-rc.3', 'The manifest must pin the exact DSH version')
  assert.equal(manifestText, JSON.stringify(manifest, null, 2) + '\n')
  assert.equal(getDshRuntimeVersion(), manifest.engines.dsh, 'The installed DSH runtime must be the pinned version')
  assert.equal(evaluatePluginCompatibility(manifest), undefined, 'DSH 0.3.0-rc.3 must accept the generated manifest')
  for (const runtime of ['0.3.0-rc.4', '0.3.0', '0.4.0']) {
    assert.deepEqual(
      evaluatePluginCompatibility(manifest, {}, runtime)?.requirements,
      { 'engines.dsh': manifest.engines.dsh },
      `DSH ${runtime} must reject the generated manifest`
    )
  }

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
  assert.deepEqual(generatedDeclaration.config.plugins.at(-1), {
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
  succeeded(runGenerator(crlfRoot, [], STANDARD_PATCH.replaceAll('\n', '\r\n')), 'CRLF transport variant')
  assert.deepEqual(readFileSync(join(outputDirectory(crlfRoot), 'cordis.patch.yml')), patchBytes)

  const help = runGenerator(root, ['--help'])
  succeeded(help, 'help')
  assert.match(help.stdout, /^Usage: node scripts\/managed-preset\.mjs/u)
  failed(runGenerator(root, ['one', 'two']), 'too many arguments')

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
    failed(runGenerator(rejectedRoot, [], input), label, /managed-preset: refusing Standard patch/u)
    assert.equal(existsSync(outputDirectory(rejectedRoot)), false, label)
  }

  const userFileRoot = workspace()
  const userFileOutput = outputDirectory(userFileRoot)
  mkdirSync(userFileOutput, { recursive: true })
  writeFileSync(join(userFileOutput, 'keep.txt'), 'user-owned\n')
  failed(runGenerator(userFileRoot, [], STANDARD_PATCH), 'refuse an extra user file', /refusing to overwrite/u)
  assert.deepEqual(readdirSync(userFileOutput), ['keep.txt'])
  assert.equal(readFileSync(join(userFileOutput, 'keep.txt'), 'utf8'), 'user-owned\n')

  const conflictingRoot = workspace()
  const conflictingOutput = outputDirectory(conflictingRoot)
  mkdirSync(conflictingOutput, { recursive: true })
  writeFileSync(join(conflictingOutput, 'package.json'), '{"user":true}\n')
  failed(runGenerator(conflictingRoot, [], STANDARD_PATCH), 'refuse a conflicting generated file', /refusing to overwrite/u)
  assert.deepEqual(readdirSync(conflictingOutput), ['package.json'])
  assert.equal(readFileSync(join(conflictingOutput, 'package.json'), 'utf8'), '{"user":true}\n')

  const mismatchedRoot = workspace()
  const mismatchedOutput = outputDirectory(mismatchedRoot)
  mkdirSync(mismatchedOutput, { recursive: true })
  writeFileSync(join(mismatchedOutput, 'cordis.patch.yml'), 'user-owned patch\n')
  writeFileSync(join(mismatchedOutput, 'package.json'), manifestBytes)
  failed(runGenerator(mismatchedRoot, [], STANDARD_PATCH), 'refuse a differing generated file', /refusing to overwrite/u)
  assert.deepEqual(readdirSync(mismatchedOutput).sort(), ['cordis.patch.yml', 'package.json'])
  assert.equal(readFileSync(join(mismatchedOutput, 'cordis.patch.yml'), 'utf8'), 'user-owned patch\n')
  assert.deepEqual(readFileSync(join(mismatchedOutput, 'package.json')), manifestBytes)

  const cacheFileRoot = workspace()
  writeFileSync(join(cacheFileRoot, '.cache'), 'not a directory\n')
  failed(runGenerator(cacheFileRoot, [], STANDARD_PATCH), 'refuse a non-directory cache')
  assert.equal(readFileSync(join(cacheFileRoot, '.cache'), 'utf8'), 'not a directory\n')

  const targetFileRoot = workspace()
  const targetFile = outputDirectory(targetFileRoot)
  mkdirSync(join(targetFileRoot, '.cache'))
  writeFileSync(targetFile, 'user-owned target\n')
  failed(runGenerator(targetFileRoot, [], STANDARD_PATCH), 'refuse a non-directory output target')
  assert.equal(readFileSync(targetFile, 'utf8'), 'user-owned target\n')

  const emptyTargetRoot = workspace()
  const emptyTarget = outputDirectory(emptyTargetRoot)
  mkdirSync(emptyTarget, { recursive: true })
  succeeded(runGenerator(emptyTargetRoot, [], STANDARD_PATCH), 'empty target generation')
  assert.deepEqual(readdirSync(emptyTarget).sort(), ['cordis.patch.yml', 'package.json'])
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

process.stdout.write('managed-preset smoke: ok\n')
