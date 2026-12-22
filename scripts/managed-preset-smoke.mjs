import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import {
  BUNDLE_PATCH_PATH,
  DSH_VERSION,
  MANAGED_PATCH_SHA256,
  PACKAGE_NAME,
  PRESET_ID,
  PRESET_NAME,
  PRESET_ROW_ID,
  STANDARD_PATCH_BYTES,
  STANDARD_PATCH_SHA256,
  STANDARD_SAMPLE_PATH,
  buildBundlePatch,
  buildManagedPresetPatch,
} from './managed-preset.mjs'

const USAGE = 'No arguments. Reads the embedded DSH 0.3.0-rc.3 Standard sample and verifies the committed bundle patch.\n'
if (process.argv.slice(2).length !== 0) {
  process.stderr.write(USAGE)
  process.exit(1)
}

const SAMPLE = readFileSync(STANDARD_SAMPLE_PATH)
const STANDARD_PATCH = SAMPLE.toString('utf8').replaceAll('\r\n', '\n')
assert.equal(SAMPLE.toString('utf8').includes('\r'), false, 'The embedded sample must use LF line endings')
assert.equal(Buffer.byteLength(STANDARD_PATCH, 'utf8'), STANDARD_PATCH_BYTES)
assert.equal(
  createHash('sha256').update(STANDARD_PATCH, 'utf8').digest('hex'),
  STANDARD_PATCH_SHA256,
  'The embedded file is not the verified DSH ' + DSH_VERSION + ' Standard patch'
)
assert.equal(DSH_VERSION, '0.3.0-rc.3')

const generatorScript = fileURLToPath(new URL('./managed-preset.mjs', import.meta.url))
const roots = []

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'contaxis-managed-preset-'))
  roots.push(root)
  mkdirSync(join(root, 'scripts'))
  copyFileSync(generatorScript, join(root, 'scripts', 'managed-preset.mjs'))
  const sample = join(root, 'third_party', 'deepseek-harness', DSH_VERSION, 'standard.patch.yml')
  mkdirSync(dirname(sample), { recursive: true })
  writeFileSync(sample, SAMPLE)
  return root
}

function bundlePatchFile(root) {
  return join(root, 'cordis.patch.yml')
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
  const derived = buildManagedPresetPatch(SAMPLE)
  const bundle = buildBundlePatch(SAMPLE)
  assert.equal(
    createHash('sha256').update(derived, 'utf8').digest('hex'),
    MANAGED_PATCH_SHA256,
    'The derived preset declaration must stay the verified rc.3 artifact'
  )
  assert.equal(readFileSync(BUNDLE_PATCH_PATH, 'utf8'), bundle, 'cordis.patch.yml must match the embedded sample and generator')
  assert.equal(createHash('sha256').update(bundle, 'utf8').digest('hex'), '235423c3327c892acac97b2577d767eb6986e7590e0cd99d0e038afcba88773f')
  assert(!bundle.includes('workspace:'), 'The bundle patch must not contain workspace references')
  assert(!/(?:[A-Za-z]:[\\/]|\/(?:Users|home)\/)/u.test(bundle), 'The bundle patch must stay free of local absolute paths')

  const originalPatches = loadOverlayPatches('managed-preset-smoke', STANDARD_SAMPLE_PATH)
  assert.equal(originalPatches.length, 1)
  assert.deepEqual(Object.keys(originalPatches[0]), ['insert'])
  assert.equal(originalPatches[0].insert.length, 1)
  const originalDeclaration = originalPatches[0].insert[0]
  assert.equal(originalDeclaration.config.id, 'standard')
  assert.equal(originalDeclaration.config.order, 1)

  const bundlePatches = loadOverlayPatches('managed-preset-smoke', BUNDLE_PATCH_PATH)
  assert.equal(bundlePatches.length, 2)
  assert.deepEqual(
    bundlePatches.map((patch) => Object.keys(patch)),
    [['insert'], ['insert']]
  )
  assert.deepEqual(bundlePatches[0], { insert: [{ id: 'contaxis', name: PACKAGE_NAME }] }, 'The original Contaxis host entry must stay first')

  const generatedPatches = [bundlePatches[1]]
  assert.equal(generatedPatches[0].insert.length, 1)
  const generatedDeclaration = generatedPatches[0].insert[0]
  assert.equal(generatedDeclaration.id, PRESET_ROW_ID)
  assert.equal(generatedDeclaration.name, originalDeclaration.name)
  assert.equal(generatedDeclaration.config.id, PRESET_ID)
  assert.equal(generatedDeclaration.config.name, PRESET_NAME)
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
    if (row.id === 'command-compact') return []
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
    ['compaction-basic']
  )
  const engine = generatedCompaction.config[0]
  assert.equal(engine.name, 'dsh-contaxis/engine')
  assert.deepEqual(engine.config, { auto: false })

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
    rows.some((row) => row.name === '@deepseek-ai/dsh-command-compact' || row.id === 'command-compact'),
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
  assert.equal((derived.match(/!!js\b/g) ?? []).length, (STANDARD_PATCH.match(/!!js\b/g) ?? []).length, 'The serialized patch must keep every !!js scalar')
  const expressionLines = (text) => text.split('\n').filter((line) => line.includes('!!js'))
  assert.deepEqual(expressionLines(derived), expressionLines(STANDARD_PATCH))

  const root = workspace()
  failed(runGenerator(root, ['--check']), 'check must report a missing generated patch', /out of date/u)
  succeeded(runGenerator(root), 'initial generation')
  assert.equal(readFileSync(bundlePatchFile(root), 'utf8'), bundle)
  const again = runGenerator(root)
  succeeded(again, 'idempotent generation')
  assert.match(again.stdout, /already up to date/u)
  succeeded(runGenerator(root, ['--check']), 'checked generation')
  assert.equal(readFileSync(bundlePatchFile(root), 'utf8'), bundle)

  const crlfRoot = workspace()
  succeeded(runGenerator(crlfRoot, ['-'], STANDARD_PATCH.replaceAll('\n', '\r\n')), 'CRLF transport variant')
  assert.equal(readFileSync(bundlePatchFile(crlfRoot), 'utf8'), bundle)

  const help = runGenerator(root, ['--help'])
  succeeded(help, 'help')
  assert.match(help.stdout, /^Usage: node scripts\/managed-preset\.mjs/u)
  failed(runGenerator(root, ['one', 'two']), 'too many arguments', /expected at most one Standard patch path/u)
  failed(runGenerator(root, ['--unknown']), 'unknown options', /unknown option/u)

  const rejectedRoot = workspace()
  const rejects = [
    ['malformed YAML', '[\n'],
    ['empty composition', '[]\n'],
    ['truncated source', STANDARD_PATCH.slice(0, 200)],
    ['lone CR line endings', STANDARD_PATCH.replaceAll('\n', '\r')],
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
    const expected = label === 'lone CR line endings' ? /refusing lone CR line endings/u : /managed-preset: refusing Standard patch/u
    failed(runGenerator(rejectedRoot, ['-'], input), label, expected)
    assert.equal(existsSync(bundlePatchFile(rejectedRoot)), false, label)
  }

  const unsafeRoot = workspace()
  mkdirSync(bundlePatchFile(unsafeRoot))
  failed(runGenerator(unsafeRoot), 'refuse a non-file bundle patch target', /refusing unsafe bundle patch target/u)
  assert.equal(existsSync(bundlePatchFile(unsafeRoot)), true)
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

process.stdout.write('managed-preset smoke: ok\n')
