import { describe, expect, it } from 'vitest'
import { releaseChannel } from '../../../scripts/validate-release.ts'

describe('release channel', () => {
  it.each([
    ['0.1.0', 'latest'],
    ['0.1.0-alpha.1', 'alpha'],
    ['0.1.0-beta.2', 'beta'],
    ['0.1.0-rc.1', 'rc'],
  ])('publishes %s under %s', (version, channel) => {
    expect(releaseChannel('dsh-contaxis@' + version, version)).toBe(channel)
  })

  it.each([
    ['other@0.1.0', '0.1.0'],
    ['dsh-contaxis@0.2.0', '0.1.0'],
    ['dsh-contaxis@0.0.0', '0.0.0'],
    ['dsh-contaxis@0.0.0-stage', '0.0.0-stage'],
    ['dsh-contaxis@0.1.0-latest.1', '0.1.0-latest.1'],
  ])('rejects %s for version %s', (tag, version) => {
    expect(() => releaseChannel(tag, version)).toThrow()
  })
})
