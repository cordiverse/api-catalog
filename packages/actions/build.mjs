import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actions } from './actions.mjs'

const dir = dirname(fileURLToPath(import.meta.url))

const shared = {
  bundle: true,
  minify: true,
  keepNames: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  logLevel: 'info',
}

// Each action `<name>` is bundled from `src/<name>-entry.ts` to `<name>/dist/index.cjs`, next to its `action.yml`.
await Promise.all(actions.map(name => build({
  ...shared,
  entryPoints: [resolve(dir, `src/${name}-entry.ts`)],
  outfile: resolve(dir, `${name}/dist/index.cjs`),
})))
