import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll } from 'vitest'

// The TypeScript package of this repository, which fixture repositories install as their own.
const typescript = dirname(createRequire(import.meta.url).resolve('typescript/package.json'))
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
 * its sources through the `paths` of the root `tsconfig.json`, the given files and an installed TypeScript.
 *
 * @param subdir - the directory of the workspace relative to the repository root
 */
export function createFixtureRepo(files: Record<string, string>, subdir = '') {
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
    mkdirSync(dirname(join(dir, subdir, path)), { recursive: true })
    writeFileSync(join(dir, subdir, path), content)
  }
  git(dir, ['init', '-b', 'main'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  mkdirSync(join(dir, subdir, 'node_modules'), { recursive: true })
  symlinkSync(typescript, join(dir, subdir, 'node_modules/typescript'), 'junction')
  return dir
}
