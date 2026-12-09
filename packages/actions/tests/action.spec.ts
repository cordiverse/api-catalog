import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type ArtifactClient, ArtifactNotFoundError } from '@actions/artifact'
import { DOCS_SCHEMA_VERSION, REPORT_MARKER, SCHEMA_VERSION } from '@cordisjs/api-catalog-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCommentAction } from '../src/comment.ts'
import { runBuildAction } from '../src/build.ts'
import { runPrAction } from '../src/pr.ts'

// The TypeScript package of this repository, which fixture repositories install as their own.
const typescript = dirname(createRequire(import.meta.url).resolve('typescript/package.json'))
const tempDirs: string[] = []
const savedEnv = { ...process.env }

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]) {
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

function createFixtureRepo(baseCode: string, headCode: string) {
  const dir = makeTempDir('api-catalog-action-repo-')
  git(dir, ['init', '-b', 'main'])
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'fixture-root',
    private: true,
    workspaces: ['packages/*'],
  }))
  const pkgDir = join(dir, 'packages/foo')
  mkdirSync(join(pkgDir, 'src'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'foo',
    main: 'lib/index.js',
    types: 'lib/index.d.ts',
  }))
  writeFileSync(join(pkgDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'es2024',
      module: 'nodenext',
      moduleResolution: 'nodenext',
      rootDir: 'src',
      outDir: 'lib',
    },
    include: ['src'],
  }))
  writeFileSync(join(pkgDir, 'src/index.ts'), baseCode)
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'base'])
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

  git(dir, ['checkout', '-b', 'feat'])
  writeFileSync(join(pkgDir, 'src/index.ts'), headCode)
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'head'])

  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(typescript, join(dir, 'node_modules/typescript'), 'junction')
  return dir
}

function parseOutputs(file: string) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const outputs: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const match = /^([^=<]+)<<(.+)$/.exec(lines[i])
    if (match) {
      const [, key, delimiter] = match
      const value: string[] = []
      while (++i < lines.length && lines[i] !== delimiter) value.push(lines[i])
      outputs[key] = value.join('\n')
    } else if (lines[i].includes('=')) {
      const idx = lines[i].indexOf('=')
      outputs[lines[i].slice(0, idx)] = lines[i].slice(idx + 1)
    }
  }
  return outputs
}

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key]
  }
  Object.assign(process.env, savedEnv)
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('pr action', () => {
  it('uploads report artifact before failing on check issues and sets outputs', async () => {
    const repo = createFixtureRepo(
      '/** Existing function. */\nexport function foo(): number { return 1 }\n',
      '/** Existing function. */\nexport function foo(): number { return 1 }\nexport function bar(): number { return 2 }\n',
    )
    const outDir = join(makeTempDir('api-catalog-out-'), 'report')
    const outputFile = join(makeTempDir('api-catalog-gh-'), 'output.txt')
    writeFileSync(outputFile, '')

    process.env.GITHUB_BASE_REF = 'main'
    process.env.GITHUB_OUTPUT = outputFile
    process.env.INPUT_ROOT = repo
    process.env.INPUT_OUT = outDir
    process.env.INPUT_ARTIFACT = 'api-catalog'
    process.env['INPUT_FAIL-ON-ISSUE'] = 'true'

    const uploadArtifact = vi.fn(async () => ({ id: 1, size: 100 }))
    const artifactClient = { uploadArtifact } as unknown as ArtifactClient

    await runPrAction({ artifactClient })

    expect(uploadArtifact).toHaveBeenCalledTimes(1)
    expect(uploadArtifact).toHaveBeenCalledWith(
      'api-catalog',
      expect.arrayContaining([
        join(outDir, 'base.json'),
        join(outDir, 'head.json'),
        join(outDir, 'report.md'),
        join(outDir, 'pr.json'),
      ]),
      outDir,
    )
    expect(parseOutputs(outputFile)).toEqual({
      'has-changes': 'true',
      'issues': '1',
      'report-path': join(outDir, 'report.md'),
    })
    expect(process.exitCode).toBe(1)
  })

  it('skips artifact upload when artifact input is empty and respects fail-on-issue=false', async () => {
    const repo = createFixtureRepo(
      '/** Existing function. */\nexport function foo(): number { return 1 }\n',
      '/** Existing function. */\nexport function foo(): number { return 1 }\nexport function bar(): number { return 2 }\n',
    )
    const outDir = join(makeTempDir('api-catalog-out-'), 'report')

    process.env.GITHUB_BASE_REF = 'main'
    process.env.INPUT_ROOT = repo
    process.env.INPUT_OUT = outDir
    process.env.INPUT_ARTIFACT = ''
    process.env['INPUT_FAIL-ON-ISSUE'] = 'false'

    const uploadArtifact = vi.fn(async () => ({ id: 1, size: 100 }))
    const artifactClient = { uploadArtifact } as unknown as ArtifactClient

    await runPrAction({ artifactClient })

    expect(uploadArtifact).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })
})

describe('comment action', () => {
  it('skips cleanly when the workflow run has no matching artifact', async () => {
    const eventFile = join(makeTempDir('api-catalog-event-'), 'event.json')
    writeFileSync(eventFile, JSON.stringify({ workflow_run: { id: 42, head_sha: 'abc' } }))

    process.env.GITHUB_REPOSITORY = 'cordiverse/cordis'
    process.env.GITHUB_EVENT_PATH = eventFile
    process.env.INPUT_TOKEN = 'secret'
    process.env.INPUT_ARTIFACT = 'api-catalog'

    const getArtifact = vi.fn(async () => {
      throw new ArtifactNotFoundError('not found')
    })
    const downloadArtifact = vi.fn()
    const artifactClient = { getArtifact, downloadArtifact } as unknown as ArtifactClient

    await runCommentAction({ artifactClient })

    expect(getArtifact).toHaveBeenCalledWith('api-catalog', {
      findBy: {
        token: 'secret',
        repositoryOwner: 'cordiverse',
        repositoryName: 'cordis',
        workflowRunId: 42,
      },
    })
    expect(downloadArtifact).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('downloads the artifact and posts a comment when there are API changes', async () => {
    const eventFile = join(makeTempDir('api-catalog-event-'), 'event.json')
    writeFileSync(eventFile, JSON.stringify({ workflow_run: { id: 99, head_sha: 'deadbeef' } }))

    process.env.GITHUB_REPOSITORY = 'cordiverse/cordis'
    process.env.GITHUB_EVENT_PATH = eventFile
    process.env.INPUT_TOKEN = 'secret'
    process.env.INPUT_ARTIFACT = 'api-catalog'

    const getArtifact = vi.fn(async () => ({
      artifact: { id: 7, name: 'api-catalog', size: 100 },
    }))
    const downloadArtifact = vi.fn(async (_id: number, options?: { path?: string }) => {
      const dir = options!.path!
      writeFileSync(join(dir, 'pr.json'), JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        number: 12,
        headCommit: 'deadbeef',
        baseCommit: 'cafebabe',
        hasChanges: true,
        issues: 0,
      }))
      writeFileSync(join(dir, 'report.md'), `${REPORT_MARKER}\n### Added\n`)
      return { downloadPath: dir }
    })
    const artifactClient = { getArtifact, downloadArtifact } as unknown as ArtifactClient

    const calls: { url: string; method: string }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (url.endsWith('/pulls/12')) {
        return new Response(JSON.stringify({ head: { sha: 'deadbeef' } }), { status: 200 })
      }
      if (url.includes('/issues/12/comments') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (url.endsWith('/issues/12/comments') && method === 'POST') {
        return new Response(JSON.stringify({ id: 555 }), { status: 201 })
      }
      return new Response('unexpected', { status: 500 })
    })

    await runCommentAction({ artifactClient })

    expect(downloadArtifact).toHaveBeenCalledTimes(1)
    expect(calls.map(call => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /repos/cordiverse/cordis/pulls/12',
      'GET /repos/cordiverse/cordis/issues/12/comments',
      'POST /repos/cordiverse/cordis/issues/12/comments',
    ])
  })
})

describe('build action', () => {
  it('writes the documentation catalog to the given output file and sets its path', () => {
    const repo = createFixtureRepo(
      'export function foo(): number { return 1 }\n',
      '/** Foo. */\nexport function foo(): number { return 1 }\n',
    )
    const out = join(makeTempDir('api-catalog-build-'), 'api-catalog.json')
    const outputFile = join(makeTempDir('api-catalog-gh-'), 'output.txt')
    writeFileSync(outputFile, '')

    process.env.GITHUB_OUTPUT = outputFile
    process.env.INPUT_ROOT = repo
    process.env.INPUT_OUT = out

    runBuildAction()

    const catalog = JSON.parse(readFileSync(out, 'utf8'))
    expect(catalog.schema_version).toBe(DOCS_SCHEMA_VERSION)
    expect(catalog.source_commit).toBe(git(repo, ['rev-parse', 'HEAD']))
    expect(catalog.entries['foo:foo'].doc).toEqual({ summary: 'Foo.' })
    expect(parseOutputs(outputFile)).toEqual({ path: out })
    expect(process.exitCode).toBeUndefined()
  })
})
