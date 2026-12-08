import * as core from '@actions/core'
import { runCommentAction } from './comment.ts'

runCommentAction().catch((error) => {
  core.setFailed(error instanceof Error ? error.message : String(error))
})
