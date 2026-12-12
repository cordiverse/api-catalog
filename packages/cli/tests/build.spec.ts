import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DOCS_SCHEMA_VERSION } from '@cordisjs/api-catalog-core'
import { describe, expect, it } from 'vitest'
import { main } from '../src/index.ts'
import { createFixtureRepo, git } from './utils.ts'

describe('build', () => {
  const code = `
    /** A component. */
    export class Foo {
      /** Run with {@link Foo#stop}. */
      run() {}
      /** Stop. */
      stop() {}
    }
  `

  it('writes the documentation catalog to api-catalog.json in the working directory by default', async () => {
    const root = createFixtureRepo({ 'packages/foo/src/index.ts': code })
    const cwd = process.cwd()
    const dir = mkdtempSync(join(tmpdir(), 'api-catalog-cwd-'))
    try {
      process.chdir(dir)
      expect(await main(['build', '--root', root])).toBe(0)
    } finally {
      process.chdir(cwd)
    }
    const result = JSON.parse(readFileSync(join(dir, 'api-catalog.json'), 'utf8'))
    rmSync(dir, { recursive: true, force: true })
    expect(result.schema_version).toBe(DOCS_SCHEMA_VERSION)
    expect(result.source_commit).toBe(git(root, ['rev-parse', 'HEAD']))
    expect(result.entries['foo:Foo#run'].doc).toEqual({ summary: 'Run with <api:foo:Foo#stop>.' })
  })

  it('writes the documentation catalog to the path given by --out', async () => {
    const root = createFixtureRepo({ 'packages/foo/src/index.ts': code })
    const out = join(root, 'out/catalog.json')
    expect(await main(['build', '--root', root, '--out', out])).toBe(0)
    expect(JSON.parse(readFileSync(out, 'utf8')).entries['foo:Foo#run']).toBeDefined()
  })

  it('locates the entries of a workspace in a subdirectory relative to the repository root', async () => {
    const root = createFixtureRepo({ 'packages/foo/src/index.ts': code }, 'workspace')
    const out = join(root, 'out/catalog.json')
    expect(await main(['build', '--root', join(root, 'workspace'), '--out', out])).toBe(0)
    expect(JSON.parse(readFileSync(out, 'utf8')).entries['foo:Foo#run'].file).toBe('workspace/packages/foo/src/index.ts')
  })
})
