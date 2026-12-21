import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/dsh/host.ts', preset: 'src/dsh/preset.ts' },
  clean: true,
  dts: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  deps: { alwaysBundle: [/^zod(?:\/|$)/], neverBundle: [/^node:/, /^@deepseek-ai\//] },
  fixedExtension: false,
})
