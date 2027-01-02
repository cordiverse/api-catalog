# api-catalog

api-catalog extracts the public API of a TypeScript workspace, compares it between the base and the head of a pull request, checks JSDoc annotations, stability tags and export completeness, and maintains a pull request comment summarizing the changes.

| Action | Description |
| --- | --- |
| `cordiverse/api-catalog/check@v0` | Compare the workspace against the base branch, check API rules and upload the report artifact |
| `cordiverse/api-catalog/comment@v0` | Download the report artifact from a completed `workflow_run` and post or update the pull request comment |
| `cordiverse/api-catalog/build@v0` | Generate the documentation catalog (`api-catalog.json`) for the documentation site |

## GitHub Actions

All actions are self-contained and require no package installation of their own in the target repository. Separating report generation into a dedicated `pull_request` workflow allows it to run in parallel with build and test jobs and immediately trigger the `workflow_run` comment workflow upon completion, while keeping write permissions isolated from untrusted pull request code.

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
      - uses: cordiverse/api-catalog/check@v0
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

`cordiverse/api-catalog/check@v0` uploads the report artifact before failing on check issues, and `cordiverse/api-catalog/comment@v0` skips cleanly if the triggering workflow run did not produce the artifact. For repositories that do not accept fork pull requests and grant `pull-requests: write` to the `pull_request` workflow, pass `comment: true` to `cordiverse/api-catalog/check@v0` to post the comment within the same job.

### `cordiverse/api-catalog/check`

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

### `cordiverse/api-catalog/build`

The action writes the documentation catalog of the workspace, as the [`build` command](#documentation) does. It only generates the file; committing or publishing it is left to the workflow. The extractor uses the TypeScript installation of the workspace, so dependencies must be installed before the action runs.

```yaml
steps:
  - uses: actions/checkout@v6
  - uses: actions/setup-node@v6
    with:
      node-version: 26
  - run: npm install -g --force corepack@latest && corepack enable
  - run: yarn
  - uses: cordiverse/api-catalog/build@v0
    with:
      out: docs/.release/api-catalog.json
```

| Input | Default | Description |
| --- | --- | --- |
| `root` | current directory | Workspace root directory. |
| `out` | `api-catalog.json` | Output file, relative to the current directory. |

Outputs: `path` (path to the generated catalog).

The definitions and sources of the actions are in [`packages/actions`](packages/actions). A tag contains each action at `<name>/action.yml` with its bundle at `<name>/dist/index.cjs`: `@canary` follows the latest commit of `main`, and `vX.Y.Z` with the floating `vX` follows a release, published when the `version` in [`packages/actions/package.json`](packages/actions/package.json) changes on `main`.

## Catalog

The catalog contains every declaration that is reachable from an entry point of a workspace package, together with its members. The entry points are the subpaths of `exports` in the package manifest, excluding wildcard subpaths, mapped from `outDir` to `rootDir` of the package `tsconfig.json`. Workspace packages are resolved to their sources, so that a module augmentation such as `declare module 'cordis'` contributes members to the augmented declaration. Members inherited by an interface from local interfaces or mapped utility types (such as `Pick`, `Omit` and `Record`) are expanded with their resolved types. These members represent the expanded base types, which the signature of the interface therefore omits: `interface Context extends Pick<Fiber, 'effect'>` contributes the member `Context#effect` and no line to the signature of `Context`.

An event map is an interface passed as the type argument of the class `EventEmitter` of the package `cordis`, such as `Events` in `Pick<EventEmitter<Events>, 'on'>` or `Fiber.Events` in `new EventEmitter<Fiber.Events>(ctx)`. The type references in the workspace and in the declaration files of its dependencies are searched, so that the members added to `Events` by a module augmentation are events as well. Each method or property member of an event map is an event, which has `event: true`.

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

### Stability and Deprecation

The stability and the deprecation of an entry are independent: an entry may be experimental and deprecated at once, which allows its removal without a major version.

The `stability` field states how stable the entry is:

| Stability | Condition |
| --- | --- |
| `internal` | The entry is tagged with `@internal`. |
| `experimental` | The entry is tagged with `@experimental`. |
| `stable` | The entry has neither tag. |

`@internal` takes precedence over `@experimental` on the same declaration. An entry without either tag inherits the stability of its container, such as the class of a method, when that stability is not `stable`.

The `deprecated` field is `true` when the entry or one of its containers is tagged with `@deprecated`, and absent otherwise. An overloaded callable is deprecated when all of its public overloads are; when only some of them are, the entry is not deprecated, and its `deprecatedOverloads` field lists the signatures of those overloads, each a line of `signature`. Reports show `@deprecated` before each of these lines, and a change of them is a change of the stability of the entry.

### Signature

The signature of an entry consists of its type parameters, parameters, return type, type and modifiers (`protected`, `abstract`, `readonly`, `?`). Inferred types are part of the signature. In the types that the TypeScript checker prints, trailing type arguments equal to the defaults of their type parameters are omitted, such as `Box` for `Box<any>` with `interface Box<T = any>`, so that a change of a default is reported on the generic type rather than on each signature that uses it. Implementations, comments and locations are not. The implementation signature of an overloaded function or method is not part of the API. A namespace merged into a declaration adds the line `namespace` to its signature; reports omit this line when the signature has other lines, and the addition or removal of the namespace alone is not a change, as its members are compared as entries of their own.

### Documentation

The documentation of entries is extracted only for the `build` command (the `docs` option of `extract()`); the catalogs of the other commands do not contain it. The `doc` field of an entry contains its JSDoc documentation: the summary and the `@remarks`, `@param`, `@returns`, `@see`, `@deprecated` (message), `@example` and `@dispatch` tags, together with the other block tags except `@experimental`, `@internal`, `@hidden`, `@expand`, `@expandType`, `@preventExpand`, `@instance` and `@rename`. Text fields are Markdown with the comment margin removed.

An entry may also have the following fields, which are extracted only with the documentation:

- `members`: the non-internal members of an enum in declaration order, each with its `name`, its initializer as written (`value`, absent for an implicit value), its `stability`, `deprecated` and `hidden` fields and the documentation of its own JSDoc comment (`doc`).
- `hidden`: `true` when the entry is tagged with `@hidden`, which omits it from the members that the documentation of its container lists. An overloaded entry is hidden when all of its overloads are tagged; otherwise each tagged overload has `hidden: true`, which omits its signature from the documentation while its documentation still applies to the overloads that share it.
- `hiddenParams`: the trailing parameters of the entry, or of an overload, tagged `@hidden` in their own JSDoc comment, which the documentation omits. A constructor parameter property is not hidden this way, as its JSDoc documents the property. Likewise, each deprecated overload of an entry with `deprecatedOverloads` has `deprecated: true`, and the documentation of the entry omits the `@deprecated` message, which belongs to the overloads.
- `augmented`: `true` when the member is declared in a module augmentation (a `declare module '<specifier>'` block of a module file), by its own declarations or by the `extends` clause that it is expanded from, such as `Context#fiber` declared in `fiber.ts`. The documentation of its container omits it, as the module that declares it documents it.
- `doc.events`: the identifiers of the event maps of a class or interface, which are the type arguments of the `EventEmitter` types in its `extends` clauses, such as `cordis:Fiber.Events` for `Fiber` extending `Pick<EventEmitter<Fiber.Events>, 'on'>`.
- `origin`: the identifier of the member that a member expanded from an `extends` clause (`inherited`) is expanded from, such as `@cordisjs/timer:TimerService#timeout` for `cordis:Context#timeout` expanded from `Pick<TimerService, 'timeout'>`.

The expansion tags show a type alias or interface in the documentation of the entries that refer to it, following the tags of TypeDoc. Each expansion has a mode:

- `code`: the declaration of the type in a code block;
- `list`: the fields of an interface below the parameter of that type;
- `section`: the interface and its members under headings of their own.

An `@expandType <reference> [mode]` tag expands a type in the documentation of the entry, such as `@expandType Settled` on `Fiber#settled` and `@expandType EventEmitter.Options section` on the constructor of `EventEmitter`. The reference is an entry id or a path resolved against the containers of the entry from the innermost one, so `Settled` and `Fiber.Settled` both resolve to `Fiber.Settled`. Without a mode, an interface that a parameter of the entry refers to is expanded as a `list`, and another type as `code`. The `doc.expands` field lists the types in source order, each with its `id`, its `mode` and its `code`: the source text of its declarations without their JSDoc comments and the `export` and `declare` modifiers.

An `@expand [mode]` tag on a type alias or interface expands the type in the documentation of every entry that refers to it, in the mode `list` for an interface and `code` for a type alias by default; the type has the expansion in its `doc.expand` field. A `@preventExpand <reference>` tag excludes the entry from the expansion of the type, which the `doc.preventExpands` field lists.

An `@instance <name>` tag on a class or interface declares the conventional name of its instances, such as `@instance ctx` on `Context`, which the `doc.instance` field contains. Documentation names instance members after it, such as `ctx.use` for `Context#use`.

A `@rename <name>` tag declares the name under which documentation shows an entry, which the `doc.rename` field contains: a chain of identifiers joined by `.` that replaces the last segment of its path, such as `@rename std.timer` on `Context#"std:timer"`, shown as `ctx.std.timer`. The identifier of the entry is unchanged.

An entry with more than one distinct public signature (implementation signatures excluded) also has an `overloads` field, which lists each signature, a line of `signature`, with the documentation of its own JSDoc comment. An overload without JSDoc content, such as one that shares the contract documented on the first overload, has no documentation of its own; documentation is never copied between overloads. The `doc` field of the entry remains the documentation of the entry as a whole.

The documentation of an entry is taken from the first of its declarations that carries JSDoc content, which is a summary or a block tag other than `@experimental`, `@internal` and `@hidden`:

- an overloaded callable takes the first public overload with content, which documents the shared contract;
- a member expanded from an `extends` clause, including `Pick` and other mapped types, takes the declaration of the original member, such as `Fiber#effect` for `Context#effect`;
- a class member without content that overrides a member of a base class or an implemented interface takes the documentation of that member, searched recursively.

Inline links (`{@link X}`, `{@link X | text}`, `{@linkcode X}`, `{@linkplain X}`) and the leading reference of `@see X` are resolved to entries:

| Reference | Result |
| --- | --- |
| Non-internal entry | `[label](api:<entry id>)`, or `<api:<entry id>>` without a label |
| Member of a non-internal enum | `[label](api:<enum id>.<member>)`, or `<api:<enum id>.<member>>` without a label, such as `<api:cordis:FiberState.ACTIVE>` |
| Member keyed by a symbol, written as accessed on an instance, such as `ctx[Context.services]` | `[label](api:<member id>)`, labeled with the reference as written |
| URL | `[label](url)`, or `<url>` without a label |
| Other | `label` without a link |

The label is the text after `|` (or after the first whitespace) when present. A link to an entry without a label, except `{@linkplain}`, becomes an autolink, which leaves the label to the consumer: the documentation site shows the name of the entry, such as `fiber.state` or `FAILED`. Otherwise, the label is the reference as written; a label taken from the reference, and every `{@linkcode}` label, is formatted as inline code, and `{@linkplain}` labels are never formatted. Inline links inside code spans, fenced code blocks and `@example` are kept verbatim.

In a keyed reference `<instance>[<key>]`, the instance is a name declared by `@instance`, and the key is a static property of a class that holds a unique symbol; the reference resolves to the member keyed by that symbol. A member keyed by such a symbol is named by the static property, as `Context#[Context.services]`, even when its declaration writes the key through another expression of the same symbol type.

A reference resolves to the first entry found by:

1. for `A.b` or `A#b`, the member `b` of the entry of `A`, trying the written separator first (so `Context.use` resolves to `Context#use`, and `Context.effect` to the expanded `Context#effect`);
2. the entry that declares the symbol resolved by the TypeScript checker at the location of the comment;
3. the entry whose path within the module of the documented entry equals the reference, with either separator for the last segment.

The `build` command writes the non-internal entries of all packages, including packages marked `"private": true`, to `api-catalog.json` in the current directory, or to the file given by `--out`. The location of each entry refers to the commit `source_commit`:

- `file`: the file of the primary declaration, relative to the root of the repository;
- `line` and `endLine`: the first and last lines of the primary declaration, including the overloads and the implementation that directly follow it.

For example, `https://github.com/<owner>/<repo>/blob/<source_commit>/<file>#L<line>-L<endLine>` is the permanent link to the source of an entry on GitHub.


```json
{
  "schema_version": 2,
  "source_commit": "<commit of HEAD>",
  "entries": {
    "cordis:Fiber#restart": {
      "id": "cordis:Fiber#restart",
      "module": "cordis",
      "path": "Fiber#restart",
      "name": "restart",
      "kind": "method",
      "file": "packages/core/src/fiber.ts",
      "line": 861,
      "endLine": 864,
      "stability": "experimental",
      "tag": "experimental",
      "signature": "restart(): void",
      "doc": {
        "summary": "Schedule a reload of this fiber with its current configuration.\nThrows a `FiberError` if disposed."
      }
    }
  }
}
```

## API Check Rules

Checks run on non-inherited entries:

- `exposed-underscore`: the underscore prefix of a name must agree with the visibility of the declaration:
  - an exported class or function, or a non-private method or property, whose name starts with an underscore must be made private/unexported, tagged with `@internal` or `@deprecated`, or tagged directly with `@experimental`;
  - a class member tagged directly with `@internal`, rather than inheriting the tag from an internal class, must have a name that starts with an underscore. Symbol-keyed members are exempt.
- `missing-jsdoc`: every public runtime API (exported classes, public class members and methods including `abstract` methods, exported functions, runtime constants, enums, members on `Context`, and events) must carry JSDoc prose, `@see` or `@deprecated` (on the first public overload for overloaded declarations). Exempt: `@internal` entries, exported types and plain interfaces, methods overriding a base class or implemented interface member, symbol-keyed protocol or lifecycle implementations, and constructors.
- `invalid-tag-position`: modifier tags (`@experimental`, `@internal`, `@hidden`) must not carry trailing text; place summary prose before the tag.
- `redundant-jsdoc-type`: `@param` and `@returns` tags must omit JSDoc `{type}` annotations.
- `invalid-param-tag`: `@param` tags must refer to existing parameters on callable declarations (supporting dotted root paths such as `@param options.foo`) and must not repeat `public` or `protected` constructor parameter properties; a parameter tagged `@hidden` in its own JSDoc, which the documentation omits, must be followed only by hidden parameters.
- `invalid-expand-tag`: `@expandType <reference> [mode]` must reference a type alias or interface, with a mode among `code`, `list` (an interface that a parameter refers to) and `section` (an interface); `@expand [mode]` must be placed on a type alias or interface; `@preventExpand <reference>` must reference a type with an `@expand` tag.
- `invalid-instance-tag`: `@instance` tags must name an identifier on a class or interface, and the tags of an entry must not name different identifiers.
- `invalid-rename-tag`: `@rename` tags must name a chain of identifiers joined by `.`, and the tags of an entry must not name different chains.
- `redundant-stability-tag`: stability tags (`@experimental`, `@deprecated`, `@internal`) must not be duplicated or redundantly repeated from a container, and `@experimental` must not be shadowed by `@internal` on the same declaration. `@deprecated` may combine with `@experimental` or `@internal`. Exempt: direct `@experimental` on underscore-prefixed members of `@experimental` containers, and `@deprecated` with a replacement message on members of `@deprecated` containers.
- `hidden-stable`: every entry and enum member tagged `@hidden`, which the documentation omits, must be experimental or deprecated, directly or through its container. An overloaded callable is checked only when all of its overloads are tagged, as the documentation hides it only then. Exempt: hidden overloads and parameters, and symbol-keyed members, which implement protocols.
- `invalid-event-dispatch`: every event must carry `@dispatch <emit|emitAsync|bail|bailAsync|cascade>`, the method that dispatches it; `cascade` dispatches exactly the events whose signature has a trailing `next` parameter.
- `forgotten-export`: every same-package symbol referenced by a non-internal public API signature must be publicly exported (at least via `export type`, and not `@internal`) from that package. Exempt: non-recursive, non-`@internal` type aliases that are not exported from their declaring file (their referenced types are still checked recursively).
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
