import * as core from '@actions/core'
import { runPrAction } from './pr.ts'

runPrAction().catch((error) => {
  core.setFailed(error instanceof Error ? error.message : String(error))
})
