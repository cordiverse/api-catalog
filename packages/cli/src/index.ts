import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type Catalog, type CatalogDiff, check, type CheckIssue, createDocsCatalog, diff, type DocsCatalog, extract,
  getWorkspacePackages, isEmptyDiff, loadTypeScript, render, REPORT_MARKER, SCHEMA_VERSION,
} from '@cordisjs/api-catalog-core'

/** The metadata of a pull request report, written by `pr` and read by `comment`. */
export interface ReportMeta {
  /** The version of the catalog format. */
  schemaVersion: typeof SCHEMA_VERSION
  /** The pull request number, if known. */
  number?: number
  /** The commit whose catalog is the head of the report. */
  headCommit: string
  /** The merge base whose catalog is the base of the report. */
  baseCommit: string
  /** Whether the diff contains any API changes. */
  hasChanges: boolean
  /** The number of check issues. */
  issues: number
}

/** Options of {@link runPr}. */
export interface PrOptions {
  /** The Git ref of the base branch to compare against. */
  base: string
  /** The path of the workspace root. Defaults to the current working directory. */
  root?: string
  /** The output directory for report files. Defaults to `api-catalog`. */
  out?: string
  /** The repository URL for source links. Defaults to the GitHub Actions repository. */
  repository?: string
  /** The pull request number. Defaults to the number from `GITHUB_EVENT_PATH`. */
  number?: number
}

/** The result of {@link runPr}. */
export interface PrResult {
  /** The catalog of the merge base. */
  base: Catalog
  /** The catalog of the working tree. */
  head: Catalog
  /** The diff between the base and head catalogs. */
  diff: CatalogDiff
  /** The check issues newly introduced relative to the base catalog. */
  issues: CheckIssue[]
  /** The rendered Markdown report. */
  report: string
  /** The metadata written to `pr.json`. */
  meta: ReportMeta
  /** The resolved output directory. */
  out: string
  /** The resolved path of `report.md`. */
  reportPath: string
}

/** Options of {@link runBuild}. */
export interface BuildOptions {
  /** The path of the workspace root. Defaults to the current working directory. */
  root?: string
  /** The output file. Defaults to `api-catalog.json` in the current working directory. */
  out?: string
}

/** The result of {@link runBuild}. */
export interface BuildResult {
  /** The documentation catalog. */
  catalog: DocsCatalog
  /** The resolved path of the output file. */
  out: string
}

/** Options of {@link runComment}. */
export interface CommentOptions {
  /** The directory containing `pr.json` and `report.md`. */
  dir: string
  /** The GitHub token for API requests. Defaults to `GITHUB_TOKEN`. */
  token?: string
  /** The `owner/repo` slug. Defaults to `GITHUB_REPOSITORY`. */
  repository?: string
  /** The GitHub web server URL. Defaults to `GITHUB_SERVER_URL`. */
  serverUrl?: string
  /** The GitHub REST API base URL. Defaults to `GITHUB_API_URL`. */
  apiUrl?: string
}

/** The outcome of {@link runComment}. */
export interface CommentResult {
  /** Whether a comment was created, updated or skipped. */
  action: 'created' | 'updated' | 'skipped'
  /** The identifier of the created or updated comment, if any. */
  commentId?: number
}

/** The maximum length of a GitHub comment body. */
const COMMENT_LIMIT = 65536

const USAGE = `Usage: api-catalog <command> [options]

Commands:
  extract [--root <dir>] [--out <file>]
      Write the catalog of the workspace as JSON.
  diff <base.json> <head.json> [--format md|json] [--repository <url>]
      Compare two catalogs.
  build [--root <dir>] [--out <file>]
      Write the documentation catalog of the workspace, which contains the
      non-internal entries of public packages with their documentation and the
      HEAD commit, to <file> (default: api-catalog.json).
  check [<head.json>] [--base <base.json>] [--root <dir>]
      Check the catalog against the API annotation and export rules.
      With --base, issues already present in the base are exempt.
  pr --base <ref> [--root <dir>] [--out <dir>] [--repository <url>] [--number <n>]
      Compare the workspace with the merge base of <ref> and HEAD, write the
      report to <dir>, and fail if the check reports any issue.
  comment --dir <dir>
      Create or update the report comment of a pull request on GitHub.
`

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function readCatalog(file: string) {
  const catalog = readJson<Catalog>(file)
  if (catalog.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`${file} has schema version ${catalog.schemaVersion}, expected ${SCHEMA_VERSION}`)
  }
  return catalog
}

function output(text: string, file?: string) {
  if (!file) return process.stdout.write(text.endsWith('\n') ? text : text + '\n')
  mkdirSync(dirname(resolve(file)), { recursive: true })
  writeFileSync(file, text.endsWith('\n') ? text : text + '\n')
}

function getRepositoryUrl(value?: string) {
  if (value) return value.replace(/\/$/, '')
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY } = process.env
  if (GITHUB_REPOSITORY) return `${GITHUB_SERVER_URL ?? 'https://github.com'}/${GITHUB_REPOSITORY}`
}

function readEvent(): any {
  const { GITHUB_EVENT_PATH } = process.env
  if (GITHUB_EVENT_PATH && existsSync(GITHUB_EVENT_PATH)) return readJson(GITHUB_EVENT_PATH)
  return {}
}

/** Report issues to the console, as GitHub annotations within GitHub Actions. */
function reportIssues(issues: CheckIssue[], prefix = '') {
  for (const { file: issueFile, line, rule, message } of issues) {
    const file = prefix ? `${prefix}/${issueFile}` : issueFile
    if (process.env.GITHUB_ACTIONS) {
      console.log(`::error file=${file},line=${line},title=api-catalog (${rule})::${message}`)
    } else {
      console.error(`${file}:${line}  [${rule}] ${message}`)
    }
  }
}

function git(args: string[], cwd: string) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/**
 * Link the dependencies of the head workspace into the base worktree, so that
 * external types resolve to the same declarations on both sides.
 */
function linkDependencies(root: string, baseRoot: string) {
  const typescript = loadTypeScript(root)
  const dirs = [root, ...getWorkspacePackages(typescript, root).map(pkg => pkg.dir)]
  for (const dir of new Set(dirs)) {
    const source = join(dir, 'node_modules')
    const target = join(baseRoot, relative(root, dir), 'node_modules')
    if (!existsSync(source) || existsSync(target) || !existsSync(dirname(target))) continue
    symlinkSync(source, target, 'junction')
  }
}

/**
 * Compare the working tree against the merge base of `options.base` and `HEAD`,
 * write the report files to `options.out`, append the job summary, and emit check annotations.
 */
export function runPr(options: PrOptions): PrResult {
  if (!options.base) throw new Error('missing --base <ref>')
  const root = realpathSync(resolve(options.root ?? '.'))
  const out = resolve(options.out ?? 'api-catalog')
  const toplevel = realpathSync(git(['rev-parse', '--show-toplevel'], root))
  const subdir = relative(toplevel, root)
  const headCommit = git(['rev-parse', 'HEAD'], root)
  let baseCommit: string
  try {
    baseCommit = git(['merge-base', options.base, 'HEAD'], root)
  } catch (error) {
    throw new Error(
      `failed to find merge base between ${options.base} and HEAD; `
      + 'ensure the base branch and full history are fetched (e.g. fetch-depth: 0)',
      { cause: error },
    )
  }

  // Both sides use the TypeScript of the head, so that signatures are printed alike.
  const typescript = loadTypeScript(root)
  const head = extract({ root, typescript })
  const worktree = mkdtempSync(join(tmpdir(), 'api-catalog-'))
  let base: Catalog
  try {
    git(['worktree', 'add', '--detach', worktree, baseCommit], toplevel)
    const baseRoot = join(worktree, subdir)
    linkDependencies(root, baseRoot)
    base = extract({ root: baseRoot, typescript })
  } finally {
    try {
      git(['worktree', 'remove', '--force', worktree], toplevel)
    } catch {
      rmSync(worktree, { recursive: true, force: true })
      git(['worktree', 'prune'], toplevel)
    }
  }

  const event = readEvent()
  const number = options.number ?? event.pull_request?.number
  const catalogDiff = diff(base, head)
  const issues = check(head, base)
  const report = render(catalogDiff, {
    repository: getRepositoryUrl(options.repository),
    baseCommit,
    headCommit,
    issues,
    subdir: subdir.split(sep).join('/'),
  })
  const hasChanges = !isEmptyDiff(catalogDiff)
  const meta: ReportMeta = { schemaVersion: SCHEMA_VERSION, number, headCommit, baseCommit, hasChanges, issues: issues.length }
  const reportPath = join(out, 'report.md')
  mkdirSync(out, { recursive: true })
  output(JSON.stringify(base), join(out, 'base.json'))
  output(JSON.stringify(head), join(out, 'head.json'))
  output(report, reportPath)
  output(JSON.stringify(meta, null, 2), join(out, 'pr.json'))
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n')
  reportIssues(issues, subdir.split(sep).join('/'))
  return { base, head, diff: catalogDiff, issues, report, meta, out, reportPath }
}

/**
 * Write the documentation catalog of the workspace, which contains the non-internal entries
 * of its public packages and the commit of `HEAD`, to `options.out`.
 */
export function runBuild(options: BuildOptions = {}): BuildResult {
  const root = realpathSync(resolve(options.root ?? '.'))
  const out = resolve(options.out ?? 'api-catalog.json')
  let commit: string, toplevel: string
  try {
    commit = git(['rev-parse', 'HEAD'], root)
    toplevel = realpathSync(git(['rev-parse', '--show-toplevel'], root))
  } catch (error) {
    throw new Error(`failed to resolve the HEAD commit of ${root}`, { cause: error })
  }
  const subdir = relative(toplevel, root).split(sep).join('/')
  const catalog = createDocsCatalog(extract({ root, docs: true }).entries, commit, { subdir })
  output(JSON.stringify(catalog, null, 2), out)
  return { catalog, out }
}

async function request(apiUrl: string, token: string, path: string, init: RequestInit = {}) {
  const response = await fetch(apiUrl + path, {
    ...init,
    headers: {
      'accept': 'application/vnd.github+json',
      'authorization': `Bearer ${token}`,
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
    },
  })
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${await response.text()}`)
  return response.json()
}

function truncate(report: string, notice: string) {
  if (report.length <= COMMENT_LIMIT) return report
  const limit = COMMENT_LIMIT - notice.length - 2
  const cut = report.lastIndexOf('\n', limit)
  return report.slice(0, cut) + '\n\n' + notice
}

/** Create or update the pull request comment for a report directory generated by {@link runPr}. */
export async function runComment(options: CommentOptions): Promise<CommentResult> {
  if (!options.dir) throw new Error('missing --dir <dir>')
  const token = options.token ?? process.env.GITHUB_TOKEN
  if (!token) throw new Error('missing GITHUB_TOKEN')
  const repository = options.repository ?? process.env.GITHUB_REPOSITORY
  if (!repository) throw new Error('missing GITHUB_REPOSITORY')
  const serverUrl = (options.serverUrl ?? process.env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/$/, '')
  const apiUrl = (options.apiUrl ?? process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '')
  const dir = resolve(options.dir)
  // The report directory is produced by an untrusted workflow run; it is only read as data.
  const meta = readJson<ReportMeta>(join(dir, 'pr.json'))
  if (meta.schemaVersion !== SCHEMA_VERSION) throw new Error(`unsupported schema version ${meta.schemaVersion}`)
  const number = Number(meta.number)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`invalid pull request number ${meta.number}`)
  let report = readFileSync(join(dir, 'report.md'), 'utf8')
  if (!report.startsWith(REPORT_MARKER)) report = REPORT_MARKER + '\n\n' + report

  const run = readEvent().workflow_run
  const pull = await request(apiUrl, token, `/repos/${repository}/pulls/${number}`)
  if (run && pull.head.sha !== run.head_sha) {
    throw new Error(`pull request #${number} is at ${pull.head.sha}, but the report is for ${run.head_sha}`)
  }
  const runId = run?.id ?? process.env.GITHUB_RUN_ID
  const runUrl = runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : undefined
  const notice = `The report is truncated.${runUrl ? ` See the [job summary](${runUrl}) for the full report.` : ''}`
  const body = truncate(report, notice)

  let existing: any
  for (let page = 1; !existing; page++) {
    const comments: any[] = await request(apiUrl, token, `/repos/${repository}/issues/${number}/comments?per_page=100&page=${page}`)
    existing = comments.find(comment => comment.user?.type === 'Bot' && comment.body?.startsWith(REPORT_MARKER))
    if (comments.length < 100) break
  }
  if (existing) {
    await request(apiUrl, token, `/repos/${repository}/issues/comments/${existing.id}`, { method: 'PATCH', body: JSON.stringify({ body }) })
    return { action: 'updated', commentId: existing.id }
  }
  if (meta.hasChanges || meta.issues > 0) {
    const created = await request(apiUrl, token, `/repos/${repository}/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body }) })
    return { action: 'created', commentId: created.id }
  }
  return { action: 'skipped' }
}

/** Run the command line interface and resolve to the exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv
  const { values: options, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      out: { type: 'string' },
      base: { type: 'string' },
      dir: { type: 'string' },
      format: { type: 'string' },
      repository: { type: 'string' },
      number: { type: 'string' },
    },
  })
  switch (command) {
    case 'extract': {
      output(JSON.stringify(extract({ root: options.root ?? '.' }), null, 2), options.out)
      return 0
    }
    case 'build': {
      runBuild({ root: options.root, out: options.out })
      return 0
    }
    case 'diff': {
      if (positionals.length !== 2) throw new Error('expected <base.json> <head.json>')
      const result = diff(readCatalog(positionals[0]), readCatalog(positionals[1]))
      if (options.format === 'json') {
        output(JSON.stringify(result, null, 2), options.out)
      } else {
        output(render(result, { repository: getRepositoryUrl(options.repository) }), options.out)
      }
      return 0
    }
    case 'check': {
      const head = positionals[0] ? readCatalog(positionals[0]) : extract({ root: options.root ?? '.' })
      const issues = check(head, options.base ? readCatalog(options.base) : undefined)
      reportIssues(issues)
      if (issues.length) console.error(`${issues.length} API check issue(s) found.`)
      return issues.length ? 1 : 0
    }
    case 'pr': {
      const result = runPr({
        base: options.base ?? '',
        root: options.root,
        out: options.out,
        repository: options.repository,
        number: options.number ? +options.number : undefined,
      })
      return result.issues.length ? 1 : 0
    }
    case 'comment': {
      await runComment({ dir: options.dir ?? '' })
      return 0
    }
    default:
      process.stderr.write(USAGE)
      return command === undefined || command === 'help' ? 0 : 1
  }
}
