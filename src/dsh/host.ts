import type { Context } from '@deepseek-ai/cordis'

export const name = 'contaxis'

export function apply(ctx: Context): void {
  ctx.logger.debug('Contaxis loaded')
  ctx.effect(() => () => ctx.logger.debug('Contaxis unloaded'))
}
