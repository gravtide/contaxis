import { appendFileSync } from 'node:fs'
import { parse } from 'semver'
import manifest from '../package.json' with { type: 'json' }

export function releaseChannel(tag: string, version: string): string {
  const parsed = parse(version)
  if (!parsed || parsed.version !== version || tag !== manifest.name + '@' + version) {
    throw new Error('Release tag must match the package name and exact version')
  }
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) {
    throw new Error('Version 0.0.0 is reserved for development')
  }
  if (parsed.prerelease.length === 0) return 'latest'

  const [channel] = parsed.prerelease
  if (typeof channel !== 'string' || !['alpha', 'beta', 'rc', 'next'].includes(channel)) {
    throw new Error('Unsupported prerelease channel')
  }
  return channel
}

if (import.meta.main) {
  const channel = releaseChannel(process.argv[2] ?? '', manifest.version)
  const output = 'channel=' + channel + '\n'
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output)
  else process.stdout.write(output)
}
