import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ArtifactClient, ArtifactNotFoundError, DefaultArtifactClient } from '@actions/artifact'
import * as core from '@actions/core'
import { runComment } from '@cordisjs/api-catalog'
import { parseNumberInput, readEvent } from './shared.ts'

export interface CommentActionDeps {
  artifactClient?: ArtifactClient
}

export async function runCommentAction(deps: CommentActionDeps = {}): Promise<void> {
  const dir = core.getInput('dir')
  const token = core.getInput('token') || process.env.GITHUB_TOKEN

  if (dir) {
    const outcome = await runComment({ dir, token })
    core.info(`Pull request comment ${outcome.action}.`)
    return
  }

  if (!token) throw new Error('missing input "token" (and GITHUB_TOKEN is not set)')
  const repository = process.env.GITHUB_REPOSITORY
  if (!repository || !repository.includes('/')) throw new Error('missing GITHUB_REPOSITORY')
  const [repositoryOwner, repositoryName] = repository.split('/', 2)

  const event = readEvent()
  const workflowRunId = parseNumberInput('run-id') ?? event.workflow_run?.id
  if (!workflowRunId) throw new Error('missing input "run-id" (and workflow_run event is not present)')

  const artifactName = core.getInput('artifact') || 'api-catalog'
  const client = deps.artifactClient ?? new DefaultArtifactClient()
  const findBy = { token, repositoryOwner, repositoryName, workflowRunId }

  let artifactId: number
  try {
    const { artifact } = await client.getArtifact(artifactName, { findBy })
    artifactId = artifact.id
  } catch (error) {
    if (error instanceof ArtifactNotFoundError) {
      core.info(`Artifact "${artifactName}" not found for workflow run ${workflowRunId}; skipping comment.`)
      return
    }
    throw error
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'api-catalog-comment-'))
  try {
    await client.downloadArtifact(artifactId, { findBy, path: tempDir })
    const outcome = await runComment({ dir: tempDir, token })
    core.info(`Pull request comment ${outcome.action}.`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
