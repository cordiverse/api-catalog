# @cordisjs/api-catalog

Command line interface for extracting, comparing and checking the public API catalog of a TypeScript workspace.

## Usage

```sh
api-catalog extract [--root <dir>] [--out <file>]
api-catalog diff <base.json> <head.json> [--format md|json] [--repository <url>]
api-catalog build [--root <dir>] [--out <file>]
api-catalog check [<head.json>] [--base <base.json>] [--root <dir>]
api-catalog pr --base <ref> [--root <dir>] [--out <dir>] [--repository <url>] [--number <n>]
api-catalog comment --dir <dir>
```

- `extract`: writes the catalog of the workspace as JSON.
- `diff`: compares two catalog JSON files and outputs either Markdown (default) or JSON.
- `build`: writes the documentation catalog, which contains the non-internal entries of public packages with their documentation and the commit of `HEAD`, to `--out` (default `api-catalog.json` in the current directory).
- `check`: checks a catalog file (or the workspace when omitted) against the API annotation and export rules, optionally exempting issues already present in `--base`.
- `pr`: extracts the catalogs of the working tree and of the merge base of `<ref>` and `HEAD` (checked out in a temporary worktree sharing the working tree's dependencies and TypeScript installation), writes `base.json`, `head.json`, `report.md` and `pr.json` to `--out` (default `api-catalog`), appends the report to `GITHUB_STEP_SUMMARY` when set, emits check issues, and exits with `1` if any issue is reported.
- `comment`: creates or updates the pull request comment recorded in `pr.json`. When there are no API changes and no check issues, it updates an existing bot comment if present and skips creating a new one. Within a `workflow_run` event, it verifies that the pull request head matches the triggering run's `head_sha`.

## Configuration

The `api-catalog` field in the root `package.json` may override the workspace package globs:

```json
{
  "api-catalog": {
    "workspaces": ["packages/*"]
  }
}
```
