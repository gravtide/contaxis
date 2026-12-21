import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/dsh/host.ts' },
  clean: true,
  dts: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  deps: { neverBundle: [/^node:/, /^@deepseek-ai\//] },
  fixedExtension: false,
})
