import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { boot, loadProfileDirectory, readPluginMeta, resolvePluginResource } from '@deepseek-ai/dsh-app-boot'
import manifest from '../package.json' with { type: 'json' }

// The consumer sees the packed bundle and the host's Cordis instance, never a source alias.
const consumer = mkdtempDisposableSync(join(tmpdir(), 'contaxis-smoke-'))
const observer = new Context()
try {
  const root = consumer.path
  const anchor = join(root, 'package.json')
  const baseUrl = pathToFileURL(anchor).href
  const profile = { private: true, dependencies: { [manifest.name]: 'file:bundle.tgz' }, dsh: { profile: { bundles: [manifest.name] } } }
  writeFileSync(anchor, JSON.stringify(profile))
  copyFileSync(new URL('../.cache/dsh-contaxis.tgz', import.meta.url), join(root, 'bundle.tgz'))
  execSync('npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund --no-package-lock', { cwd: root, stdio: 'inherit' })

  const loaded = loadProfileDirectory('dsh', root, anchor)
  assert.deepEqual(loaded.skippedBundles, [])
  assert.equal(loaded.layers.length, 1)
  const [layer] = loaded.layers
  const packed = JSON.parse(readFileSync(join(layer.packageDir, 'package.json'), 'utf8'))
  assert.equal(packed.name, manifest.name)
  assert.equal(packed.version, manifest.version)
  assert.deepEqual(packed.peerDependencies, manifest.peerDependencies)
  assert(!JSON.stringify(packed).includes('workspace:'))
  for (const file of ['README.md', 'CHANGELOG.md', 'LICENSE', packed.types, packed.main]) {
    assert(existsSync(join(layer.packageDir, file)), 'Missing from tarball: ' + file)
  }

  const pluginName = layer.patches[0].insert[0].name
  assert.equal(pluginName, manifest.name)
  const meta = readPluginMeta(pluginName, baseUrl)
  assert(meta && !meta.error, meta?.error)
  assert(meta.icon?.startsWith('data:image/svg+xml;base64,'))
  for (const locale of ['en', 'zh']) {
    assert.equal(meta.title[locale], 'Contaxis')
    assert(meta.description[locale]?.length > 0)
  }
  assert.equal(realpathSync(resolvePluginResource(pluginName, baseUrl)), realpathSync(join(layer.packageDir, packed.main)))

  const pluginId = layer.patches[0].insert[0].id
  const configPath = join(root, 'cordis.yml')
  writeFileSync(configPath, '[]\n')
  process.env.DSH_HOME = join(root, 'home')

  const lifecycle = []
  const ctx = await boot('contaxis-smoke', configPath, layer.patches, (host) => {
    // Keep the exporter alive until the Loader has disposed all plugin fibers.
    observer.logger = host.logger
    observer.logger.exporter({
      levels: { [pluginId]: 3 },
      export({ name, args }) {
        if (name === pluginId) lifecycle.push(args[0])
      },
    })
  })
  try {
    const entry = [...ctx.loader.entries()].find(({ options }) => options.id === pluginId)
    assert.ok(entry?.fiber?.uid, 'The packed entry did not activate through the DSH Loader')
    assert.equal(entry.moduleNamespace?.name, pluginId)
    assert.equal(typeof entry.moduleNamespace?.apply, 'function')
    assert.deepEqual(lifecycle, ['Contaxis loaded'])
  } finally {
    await ctx.fiber.dispose()
  }
  assert.deepEqual(lifecycle, ['Contaxis loaded', 'Contaxis unloaded'])
  process.stdout.write('DSH bundle smoke test passed for ' + packed.name + '@' + packed.version + '\n')
} finally {
  try {
    await observer.fiber.dispose()
  } finally {
    consumer.remove()
  }
}
