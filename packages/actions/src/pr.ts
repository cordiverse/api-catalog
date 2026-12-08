import { join } from 'node:path'
import { type ArtifactClient, DefaultArtifactClient } from '@actions/artifact'
import * as core from '@actions/core'
import { runComment, runPr } from '@cordisjs/api-catalog'
import { parseBooleanInput, parseNumberInput, readEvent } from './shared.ts'

export interface PrActionDeps {
  artifactClient?: ArtifactClient
}

export async function runPrAction(deps: PrActionDeps = {}): Promise<void> {
  const event = readEvent()
  const baseRef = process.env.GITHUB_BASE_REF || event.pull_request?.base?.ref
  const base = core.getInput('base') || (baseRef ? `origin/${baseRef}` : '')
  if (!base) throw new Error('missing input "base" (and GITHUB_BASE_REF is not set)')

  const root = core.getInput('root') || '.'
  const out = core.getInput('out') || 'api-catalog'
  const repository = core.getInput('repository') || undefined
  const number = parseNumberInput('number')
  const artifact = core.getInput('artifact')
  const comment = parseBooleanInput('comment', false)
  const token = core.getInput('token') || process.env.GITHUB_TOKEN || undefined
  const failOnIssue = parseBooleanInput('fail-on-issue', true)

  const result = runPr({ base, root, out, repository, number })
  core.setOutput('has-changes', String(result.meta.hasChanges))
  core.setOutput('issues', String(result.issues.length))
  core.setOutput('report-path', result.reportPath)

  if (artifact) {
    if (deps.artifactClient || process.env.ACTIONS_RUNTIME_TOKEN) {
      const client = deps.artifactClient ?? new DefaultArtifactClient()
      const files = ['base.json', 'head.json', 'report.md', 'pr.json'].map(file => join(result.out, file))
      await client.uploadArtifact(artifact, files, result.out)
    } else {
      core.info(`Skipping artifact upload of "${artifact}" outside GitHub Actions runtime.`)
    }
  }

  if (comment) {
    const outcome = await runComment({ dir: result.out, token })
    core.info(`Pull request comment ${outcome.action}.`)
  }

  if (failOnIssue && result.issues.length > 0) {
    core.setFailed(`${result.issues.length} API check issue(s) found.`)
  }
}
