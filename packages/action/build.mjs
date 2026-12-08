import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const shared = {
  bundle: true,
  minify: true,
  keepNames: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  logLevel: 'info',
}

await Promise.all([
  build({
    ...shared,
    entryPoints: [resolve(root, 'packages/action/src/check-entry.ts')],
    outfile: resolve(root, 'check/dist/index.cjs'),
  }),
  build({
    ...shared,
    entryPoints: [resolve(root, 'packages/action/src/comment-entry.ts')],
    outfile: resolve(root, 'comment/dist/index.cjs'),
  }),
  build({
    ...shared,
    entryPoints: [resolve(root, 'packages/action/src/build-entry.ts')],
    outfile: resolve(root, 'build/dist/index.cjs'),
  }),
])
