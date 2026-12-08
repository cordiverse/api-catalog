import * as core from '@actions/core'
import { runBuild } from '@cordisjs/api-catalog'

/** Write the documentation catalog of the workspace, as the `build` command does. */
export function runBuildAction(): void {
  const root = core.getInput('root') || undefined
  const out = core.getInput('out') || undefined
  const result = runBuild({ root, out })
  core.setOutput('path', result.out)
  core.info(`Wrote ${Object.keys(result.catalog.entries).length} entries to ${result.out}.`)
}
