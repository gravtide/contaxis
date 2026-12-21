import { fileURLToPath } from 'node:url'
import { evaluatePluginCompatibility, getDshRuntimeVersion, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { describe, expect, it } from 'vitest'
import manifest from '../../package.json'
import { name } from '../../src/dsh/host'

describe('DSH bundle contract', () => {
  it('admits the pinned host and rejects the previous release candidate', () => {
    expect(getDshRuntimeVersion()).toBe(manifest.devDependencies['@deepseek-ai/dsh-app-boot'])
    expect(evaluatePluginCompatibility(manifest)).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.2')?.requirements['engines.dsh']).toBe(manifest.engines.dsh)
  })

  it('mounts only the Contaxis host entry', () => {
    const patch = fileURLToPath(new URL(manifest.dsh.bundle.patch, new URL('../../package.json', import.meta.url)))
    expect(loadOverlayPatches('dsh', patch)).toEqual([{ insert: [{ id: name, name: manifest.name }] }])
  })
})
