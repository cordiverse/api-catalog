# api-catalog

api-catalog extracts the public API of a TypeScript workspace, compares it between the base and the head of a pull request, checks JSDoc annotations, stability tags and export completeness, and maintains a pull request comment summarizing the changes.

| Action | Description |
| --- | --- |
| `cordiverse/api-catalog@v0` | Compare the workspace against the base branch, check API rules and upload the report artifact |
| `cordiverse/api-catalog/comment@v0` | Download the report artifact from a completed `workflow_run` and post or update the pull request comment |

## GitHub Actions

Both actions are self-contained and require no package installation in the target repository. Separating report generation into a dedicated `pull_request` workflow allows it to run in parallel with build and test jobs and immediately trigger the `workflow_run` comment workflow upon completion, while keeping write permissions isolated from untrusted pull request code.

```yaml
# .github/workflows/api-catalog.yml
name: API Catalog

on:
  pull_request:

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
      - uses: actions/setup-node@v6
        with:
          node-version: 26
      - run: npm install -g --force corepack@latest && corepack enable
      - run: yarn
      - uses: cordiverse/api-catalog@v0
```

```yaml
# .github/workflows/api-catalog-comment.yml
name: API Catalog Comment

on:
  workflow_run:
    workflows: [API Catalog]
    types: [completed]

permissions:
  actions: read
  pull-requests: write

jobs:
  comment:
    if: github.event.workflow_run.event == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: cordiverse/api-catalog/comment@v0
```

`cordiverse/api-catalog@v0` uploads the report artifact before failing on check issues, and `cordiverse/api-catalog/comment@v0` skips cleanly if the triggering workflow run did not produce the artifact. For repositories that do not accept fork pull requests and grant `pull-requests: write` to the `pull_request` workflow, pass `comment: true` to `cordiverse/api-catalog@v0` to post the comment within the same job.

### `cordiverse/api-catalog`

| Input | Default | Description |
| --- | --- | --- |
| `base` | `origin/<base_ref>` | Git ref to compare against. |
| `root` | `.` | Workspace root directory. |
| `out` | `api-catalog` | Output directory for `base.json`, `head.json`, `report.md` and `pr.json`. |
| `repository` | current repository | Repository URL for source links. |
| `number` | current PR | Pull request number. |
| `artifact` | `api-catalog` | Artifact name to upload. Set to `''` to skip uploading. |
| `comment` | `'false'` | Create or update the pull request comment directly. |
| `token` | `${{ github.token }}` | GitHub token used when `comment` is `'true'`. |
| `fail-on-issue` | `'true'` | Fail the step if any API check issues are found. |

Outputs: `has-changes` (`'true'` or `'false'`), `issues` (issue count) and `report-path` (path to `report.md`).

### `cordiverse/api-catalog/comment`

| Input | Default | Description |
| --- | --- | --- |
| `artifact` | `api-catalog` | Artifact name produced by the pull request workflow. |
| `dir` | `''` | Local report directory. When set, skips downloading the artifact. |
| `run-id` | triggering `workflow_run` | Workflow run ID to download the artifact from. |
| `token` | `${{ github.token }}` | GitHub token with `actions: read` and `pull-requests: write`. |

Release tags (`vX.Y.Z` and floating `vX`) include the pre-bundled action entry points, published automatically when the `version` in [`packages/action/package.json`](packages/action/package.json) changes on `main`.

## Catalog

The catalog contains every declaration that is reachable from an entry point of a workspace package, together with its members. The entry points are the subpaths of `exports` in the package manifest, excluding wildcard subpaths, mapped from `outDir` to `rootDir` of the package `tsconfig.json`. Workspace packages are resolved to their sources, so that a module augmentation such as `declare module 'cordis'` contributes members to the augmented declaration. Members inherited by an interface from local interfaces or mapped utility types (such as `Pick`, `Omit` and `Record`) are expanded with their resolved types.

The `api-catalog` field in the root `package.json` may override the workspace package globs:

```json
{
  "api-catalog": {
    "workspaces": ["packages/*"]
  }
}
```

Private members, `#private` members and declarations that are not exported are not part of the catalog. Protected members are part of it.

Each entry has an identifier of the form `<module>:<path>`, such as `cordis:Context#use` for an instance member and `cordis:Service.init` for a static or namespace member.

### Stability

| Stability | Condition |
| --- | --- |
| `internal` | The entry is tagged with `@internal`. |
| `deprecated` | The entry is tagged with `@deprecated`. |
| `experimental` | The entry is tagged with `@experimental`. |
| `stable` | The entry has none of these tags. |

An entry without these tags inherits the stability of its container, such as the class of a method, when that stability is not `stable`.

### Signature

The signature of an entry consists of its type parameters, parameters, return type, type and modifiers (`protected`, `abstract`, `readonly`, `?`). Inferred types are part of the signature. Implementations, comments and locations are not. The implementation signature of an overloaded function or method is not part of the API.

## API Check Rules

Checks run on non-inherited entries:

- `exposed-underscore`: an exported class or function, or a non-private method or property, whose name starts with an underscore must be made private/unexported, tagged with `@deprecated`, tagged directly with `@experimental`, or (for standalone declarations, interface members and `@internal` class members) tagged with `@internal`. On non-internal classes, underscore-prefixed members must use `private` rather than `@internal`.
- `missing-jsdoc`: every public runtime API (exported classes, public class members and methods including `abstract` methods, exported functions, runtime constants, enums, and members on `Context` and `Events`) must carry JSDoc prose, `@see` or `@deprecated` (on the first public overload for overloaded declarations). Exempt: `@internal` entries, exported types and plain interfaces, methods overriding a base class or implemented interface member, symbol-keyed protocol or lifecycle implementations, and constructors.
- `invalid-tag-position`: modifier tags (`@experimental`, `@internal`) must not carry trailing text; place summary prose before the tag.
- `redundant-jsdoc-type`: `@param` and `@returns` tags must omit JSDoc `{type}` annotations.
- `invalid-param-tag`: `@param` tags must refer to existing parameters on callable declarations (supporting dotted root paths such as `@param options.foo`) and must not repeat `public` or `protected` constructor parameter properties.
- `redundant-stability-tag`: stability tags (`@experimental`, `@deprecated`, `@internal`) must not be duplicated, shadowed by a higher-precedence tag on the same declaration, or redundantly repeated from a container. Exempt: direct `@experimental` on underscore-prefixed members of `@experimental` containers, and `@deprecated` with a replacement message on members of `@deprecated` containers.
- `invalid-event-mode`: every event on `Events` must carry `@mode <emit|parallel|serial|bail|waterfall>`, matching whether the signature has a trailing `next` parameter.
- `forgotten-export`: every same-package symbol referenced by a non-internal public API signature must be publicly exported (at least via `export type`, and not `@internal`) from that package.
- `undeclared-type-dependency`: external or workspace packages referenced by a non-private package's non-internal public API signatures must be declared in its `dependencies`, `peerDependencies` or `optionalDependencies` (exempting `typescript`, `@types/node` and `undici-types`).
- `cross-package-internal`: workspace packages must not access `private` members (via bracket notation) or `@internal` APIs declared in another workspace package.
- `mutable-array-param`: callables (functions, methods, constructors and call/construct signatures, including `@internal` entries) must use readonly array types (`readonly T[]` or `ReadonlyArray<T>`) rather than mutable `T[]` or `Array<T>` in top-level non-rest parameters. Exempt: rest parameters (`...args: T[]`), and parameters whose implementation body directly mutates them (or `this.<prop>` for constructor parameter properties), assigns/returns them into a mutable array target, or passes them to a mutable array parameter.
- `deprecated-usage`: non-deprecated workspace source code must not access `@deprecated` APIs declared in another workspace package. Usages within the same package or inside `@deprecated` declarations are exempt.
- `redundant-public`: class members (and constructor parameter properties that already carry `readonly` or `override`) must omit the redundant `public` modifier. Plain `public` constructor parameter properties (`constructor(public x: T)`) are exempt.
- `invalid-directive`: `// api-catalog:` directive comments must have valid syntax, known rule names and a following code line.
- `unfulfilled-expect`: `// api-catalog: expect(...)` directives must match an issue of each listed rule on the targeted code line.

### Directives

Line comments starting with `// api-catalog:` apply to the next non-comment code line (skipping blank lines and comments, including JSDoc blocks):

```ts
// api-catalog: allow(mutable-array-param) -- mutated in helper
export function helper(items: string[]): void {}

// api-catalog: expect(deprecated-usage) -- compatibility shim
return this.await()
```

- `allow(rule1, rule2)`: suppresses matching issues on the target line and stays silent if a rule is not triggered.
- `expect(rule1, rule2)`: suppresses matching issues on the target line and reports `unfulfilled-expect` if any listed rule is not triggered.
- Optional justification text may follow `--`.

Given a base catalog, an issue is exempt if the base catalog reports the same issue for the same entry.

## Packages

| Package | Description |
| --- | --- |
| [`@cordisjs/api-catalog-core`](packages/core) | Programmatic API for extraction, comparison, rule checking and Markdown reporting |
| [`@cordisjs/api-catalog`](packages/cli) | Command line interface (`api-catalog`); see [`packages/cli/README.md`](packages/cli/README.md) |
