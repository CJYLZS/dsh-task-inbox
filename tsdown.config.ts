/**
 * Build the host half only.
 *
 * The plugin has no client half: everything it does is a command plus a
 * directory watcher on the host, so there is no loader artifact to produce and
 * no platform module table to satisfy. `@deepseek-ai/*` specifiers stay
 * external because the profile resolves them; bundling one would load a second
 * copy of a host module, which fails only on first use.
 */
import { defineConfig } from 'tsdown'

/** Host-side specifiers the profile resolves at runtime. */
const HOST_EXTERNALS = /^@deepseek-ai\//

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2022',
  fixedExtension: false,
  dts: false,
  clean: false,
  sourcemap: true,
  deps: {
    neverBundle: (specifier: string) => HOST_EXTERNALS.test(specifier),
  },
})
