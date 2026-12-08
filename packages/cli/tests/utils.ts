import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

export function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

/**
 * Create a committed Git workspace with the package `foo`, whose module specifier resolves to
 * its sources through the `paths` of the root `tsconfig.json`, and the given files.
 */
export function createFixtureRepo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'api-catalog-docs-'))
  tempDirs.push(dir)
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, type: 'module', workspaces: ['packages/*'] }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2024',
        module: 'nodenext',
        moduleResolution: 'nodenext',
        strict: true,
        types: ['node'],
        paths: { foo: ['./packages/foo/src/index.ts'] },
      },
    }),
    'packages/foo/package.json': JSON.stringify({ name: 'foo', type: 'module', exports: { '.': { types: './lib/index.d.ts' } } }),
    'packages/foo/tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'es2024', module: 'nodenext', moduleResolution: 'nodenext', rootDir: 'src', outDir: 'lib' },
    }),
    ...files,
  }
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  git(dir, ['init', '-b', 'main'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'junction')
  return dir
}
