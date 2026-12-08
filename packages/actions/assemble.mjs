// Copy each action definition and its bundle from `packages/actions/<name>` to `<name>` at the
// repository root, which is the layout that `cordiverse/api-catalog/<name>@<tag>` refers to.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actions } from './actions.mjs'

const dir = dirname(fileURLToPath(import.meta.url))
const root = resolve(dir, '../..')

for (const name of actions) {
  for (const file of ['action.yml', 'dist/index.cjs']) {
    const source = resolve(dir, name, file)
    if (!existsSync(source)) throw new Error(`missing ${source}; run the build first`)
    mkdirSync(dirname(resolve(root, name, file)), { recursive: true })
    copyFileSync(source, resolve(root, name, file))
  }
  console.log(`${name}/action.yml`)
  console.log(`${name}/dist/index.cjs`)
}
