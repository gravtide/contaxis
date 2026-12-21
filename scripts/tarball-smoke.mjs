import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { auditStartupEntries, boot, loadProfileDirectory, readPluginMeta, resolvePluginResource } from '@deepseek-ai/dsh-app-boot'
import manifest from '../package.json' with { type: 'json' }

const hostServices = ['agent', 'commands', 'llm', 'session-data-persisted', 'session-projection', 'session-store'].map((id) => ({
  id,
  name: '@deepseek-ai/dsh-' + id,
}))
const presetName = manifest.name + '/preset'

function linkHostPackages(root, names) {
  // Point the isolated consumer at the same pnpm installation used by the host.
  const hostModules = fileURLToPath(new URL('../node_modules/', import.meta.url))
  for (const name of new Set(names)) {
    const target = join(root, 'node_modules', name)
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(realpathSync(join(hostModules, name)), target, 'junction')
  }
}

function verifyDeclarations(root, capacity = false) {
  const consumerPath = join(root, 'consumer.mts')
  writeFileSync(
    consumerPath,
    [
      "import type { Context } from '@deepseek-ai/cordis'",
      "import { apply as host } from 'dsh-contaxis'",
      "import { apply as preset, inject } from 'dsh-contaxis/preset'",
      'export const entries: ((ctx: Context) => void)[] = [host, preset]',
      'export const requiredServices: string[] = inject',
      ...(capacity ? ["import Engine from 'dsh-contaxis/engine'", 'export const EngineClass: typeof Engine = Engine'] : []),
    ].join('\n')
  )
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url))
  execFileSync(process.execPath, [tsc, '--ignoreConfig', '--noEmit', '--module', 'nodenext', '--target', 'esnext', '--strict', consumerPath], {
    cwd: root,
    stdio: 'inherit',
  })
}

async function verifyComposition(root, patches, enablePreset, capacity = false) {
  const configPath = join(root, capacity ? 'capacity.cordis.yml' : enablePreset ? 'managed.cordis.yml' : 'cordis.yml')
  const entries = [...hostServices]
  if (capacity) entries.push({ id: 'token-meter', name: '@deepseek-ai/dsh-token-meter' })
  if (enablePreset) {
    entries.push({
      id: 'managed',
      name: 'cordis:group',
      group: true,
      config: [
        { id: 'contaxis-preset', name: presetName, ...(capacity && { config: { localManagement: true, capacityManagement: true } }) },
        ...(capacity ? [{ id: 'contaxis-engine', name: manifest.name + '/engine', isolate: { compaction: true }, config: { auto: true } }] : []),
      ],
    })
  }
  writeFileSync(configPath, JSON.stringify(entries))

  const ctx = await boot('contaxis-smoke', configPath, patches)
  const fibers = []
  try {
    // The Host provides this service after its injected setup and imports finish.
    const { promise, resolve, reject } = Promise.withResolvers()
    const timeout = setTimeout(() => reject(new Error('The packed Host did not provide contaxisHost')), 5_000)
    const waiter = ctx.inject(['contaxisHost'], () => resolve())
    try {
      await promise
    } finally {
      clearTimeout(timeout)
      await waiter.dispose()
    }
    await ctx.loader.await()
    await auditStartupEntries(ctx, 'contaxis-smoke', (message) => assert.fail(message))
    const expected = enablePreset ? [manifest.name, presetName] : [manifest.name]
    const engineName = manifest.name + '/engine'
    if (capacity) expected.push(engineName)
    const plugins = [...ctx.loader.entries()].filter(({ options }) => [manifest.name, presetName, engineName].includes(options.name))
    assert.deepEqual(plugins.map(({ options }) => options.name).sort(), expected.sort())
    for (const { options, fiber } of plugins) {
      assert.ok(fiber?.uid, 'The packed entry did not activate through the DSH Loader: ' + options.name)
      if (options.name === engineName) {
        const { default: Engine } = await import(pathToFileURL(resolvePluginResource(engineName, pathToFileURL(configPath).href)).href)
        const engine = fiber.ctx.get('compaction')
        assert(engine instanceof Engine)
        assert.equal(engine.config.auto, false)
        assert.equal(ctx.get('compaction'), undefined)
      }
      fibers.push({ name: options.name, fiber })
    }
  } finally {
    await ctx.fiber.dispose()
  }
  for (const { name, fiber } of fibers) {
    assert.equal(fiber.uid, null, 'The DSH Loader did not release the packed entry: ' + name)
  }
}

const consumer = mkdtempDisposableSync(join(tmpdir(), 'contaxis-smoke-'))
try {
  const root = consumer.path
  const anchor = join(root, 'package.json')
  const baseUrl = pathToFileURL(anchor).href
  const profile = { private: true, dependencies: { [manifest.name]: 'file:bundle.tgz' }, dsh: { profile: { bundles: [manifest.name] } } }
  process.env.DSH_HOME = join(root, 'home')
  writeFileSync(anchor, JSON.stringify(profile))
  copyFileSync(new URL('../.cache/dsh-contaxis.tgz', import.meta.url), join(root, 'bundle.tgz'))
  execSync('npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund --no-package-lock', { cwd: root, stdio: 'inherit' })

  const loaded = loadProfileDirectory('dsh', root, anchor)
  assert.deepEqual(loaded.skippedBundles, [])
  assert.equal(loaded.layers.length, 1)
  const [layer] = loaded.layers
  assert.deepEqual(layer.patches, [{ insert: [{ id: 'contaxis', name: manifest.name }] }])
  const packed = JSON.parse(readFileSync(join(layer.packageDir, 'package.json'), 'utf8'))
  assert.equal(packed.name, manifest.name)
  assert.equal(packed.version, manifest.version)
  assert.equal(packed.main, './dist/index.js')
  assert.equal(packed.types, './dist/index.d.ts')
  assert.deepEqual(packed.exports, manifest.exports)
  assert.deepEqual(packed.peerDependencies, manifest.peerDependencies)
  assert.deepEqual(packed.peerDependenciesMeta, manifest.peerDependenciesMeta)
  assert(!JSON.stringify(packed).includes('workspace:'))
  for (const file of ['README.md', 'CHANGELOG.md', 'LICENSE', packed.types, packed.exports['./preset'].types, packed.exports['./engine'].types]) {
    assert(existsSync(join(layer.packageDir, file)), 'Missing from tarball: ' + file)
  }

  const hostMeta = readPluginMeta(manifest.name, baseUrl)
  assert(hostMeta && !hostMeta.error, hostMeta?.error)
  assert(hostMeta.icon?.startsWith('data:image/svg+xml;base64,'))
  for (const locale of ['en', 'zh']) {
    assert.equal(hostMeta.title[locale], 'Contaxis')
    assert(hostMeta.description[locale]?.length > 0)
  }
  assert.deepEqual(readPluginMeta(presetName, baseUrl), hostMeta)
  const resolvePackedEntry = (name, file) => {
    const entry = realpathSync(resolvePluginResource(name, baseUrl))
    assert.equal(entry, realpathSync(join(layer.packageDir, file)))
    return pathToFileURL(entry).href
  }
  const entries = [
    resolvePackedEntry(manifest.name, 'dist/index.js'),
    resolvePackedEntry(presetName, 'dist/preset.js'),
    resolvePackedEntry(manifest.name + '/engine', 'dist/engine.js'),
  ]
  for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session']) {
    assert.ok(packed.peerDependencies[name], 'Missing shared host peer: ' + name)
  }
  const peers = Object.keys(packed.peerDependencies)
  const optionalPeers = peers.filter((name) => packed.peerDependenciesMeta?.[name]?.optional)
  const requiredPeers = peers.filter((name) => !optionalPeers.includes(name))
  linkHostPackages(root, [...requiredPeers, ...hostServices.map(({ name }) => name), '@types/node'])
  verifyDeclarations(root)
  await verifyComposition(root, layer.patches, false)
  await verifyComposition(root, layer.patches, true)

  linkHostPackages(
    root,
    optionalPeers.filter((name) => !hostServices.some((service) => service.name === name))
  )
  for (const name of peers) {
    const hostModule = await import(name)
    for (const entry of entries) {
      const dependencyUrl = pathToFileURL(resolvePluginResource(name, entry)).href
      assert.equal(await import(dependencyUrl), hostModule, 'The packed bundle must share the host module instance: ' + name)
    }
  }

  verifyDeclarations(root, true)
  await verifyComposition(root, layer.patches, true, true)
  process.stdout.write('DSH bundle smoke test passed for ' + packed.name + '@' + packed.version + '\n')
} finally {
  consumer.remove()
}
