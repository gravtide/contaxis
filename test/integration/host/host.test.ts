import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import * as host from '../../../src/dsh/host'

it('releases the host effect on unload and reactivation', async () => {
  const ctx = new Context()
  const lifecycle: string[] = []
  ctx.logger.exporter({
    levels: { [host.name]: 3 },
    export(message) {
      if (message.name === host.name) lifecycle.push(message.args[0])
    },
  })
  try {
    const first = await ctx.plugin(host)
    await first.dispose()
    const second = await ctx.plugin(host)
    await second.dispose()
    expect(lifecycle).toEqual(['Contaxis loaded', 'Contaxis unloaded', 'Contaxis loaded', 'Contaxis unloaded'])
  } finally {
    await ctx.fiber.dispose()
  }
})
