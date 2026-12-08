import * as core from '@actions/core'
import { runBuildAction } from './build.ts'

try {
  runBuildAction()
} catch (error) {
  core.setFailed(error instanceof Error ? error.message : String(error))
}
