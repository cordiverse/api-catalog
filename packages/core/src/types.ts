/**
 * The version of the catalog format. A catalog with a different version
 * cannot be compared with a catalog of this version.
 */
export const SCHEMA_VERSION = 3

/**
 * The stability of an API entry, which is independent of its deprecation
 * (see {@link ApiEntry.deprecated}). The tag of the entry takes precedence over the
 * stability of its container.
 *
 * - `stable`: neither the entry nor its containers are tagged with `@experimental` or `@internal`.
 * - `experimental`: the entry, or its container without a tag on the entry, is tagged with `@experimental`.
 * - `internal`: the entry, or its container without a tag on the entry, is tagged with `@internal`.
 */
export type Stability = 'stable' | 'experimental' | 'internal'

/**
 * A JSDoc tag that sets the stability or the deprecation of an entry. `@internal` shadows
 * `@experimental` on the same declaration; `@deprecated` combines with either.
 */
export type StabilityTag = Exclude<Stability, 'stable'> | 'deprecated'

/** The method that dispatches an event, declared by `@dispatch` (see {@link ApiEntry.event}). */
export type EventDispatch = 'emit' | 'emitAsync' | 'bail' | 'bailAsync' | 'cascade'

/** The syntactic kind of an API entry. */
export type ApiKind =
  | 'class'
  | 'interface'
  | 'namespace'
  | 'type'
  | 'enum'
  | 'function'
  | 'variable'
  | 'constructor'
  | 'method'
  | 'property'
  | 'signature'

/** An invalid `@param` tag found on an entry's JSDoc. */
export interface InvalidParamTag {
  /** The parameter name written in `@param`. */
  name: string
  /** Why the `@param` tag is invalid. */
  /**
   * Why the tag is invalid; for `hidden-not-trailing`, the tag is the `@hidden` tag of a
   * parameter followed by a parameter that is not hidden.
   */
  reason: 'unknown' | 'non-callable' | 'param-property' | 'hidden-not-trailing'
}

/**
 * How the documentation shows an expanded type (see {@link ApiDocExpand}):
 * - `code`: the declaration of the type in a code block;
 * - `list`: the fields of an interface below the parameter of that type;
 * - `section`: the interface and its members under headings of their own.
 */
export type ExpandMode = 'code' | 'list' | 'section'

/** An invalid `@expand`, `@expandType` or `@preventExpand` tag found on an entry's JSDoc. */
export interface InvalidExpandTag {
  /** The name of the tag. */
  tag: 'expand' | 'expandType' | 'preventExpand'
  /** The text of the tag, such as `EventOptions list`. */
  name: string
  /**
   * Why the tag is invalid:
   * - `unresolved`: the reference does not resolve to an entry;
   * - `not-type`: the reference resolves to an entry other than a type alias or interface;
   * - `invalid-mode`: the mode is not `code`, `list` or `section`, or the text has extra words;
   * - `not-interface`: the mode `list` or `section` applies to a type alias;
   * - `no-parameter`: the mode `list` applies to a type that no parameter of the entry refers to;
   * - `not-declaration`: `@expand` is placed on an entry other than a type alias or interface;
   * - `not-expanded`: `@preventExpand` names a type without a valid `@expand` tag.
   */
  reason: 'unresolved' | 'not-type' | 'invalid-mode' | 'not-interface' | 'no-parameter' | 'not-declaration' | 'not-expanded'
}

/** An invalid `@instance` tag found on an entry's JSDoc. */
export interface InvalidInstanceTag {
  /** The name written in `@instance`. */
  name: string
  /**
   * Why the `@instance` tag is invalid:
   * - `not-identifier`: the name is not an identifier;
   * - `not-class`: the entry is not a class or interface;
   * - `conflict`: the entry has another `@instance` tag with a different name.
   */
  reason: 'not-identifier' | 'not-class' | 'conflict'
}

/** An invalid `@rename` tag found on an entry's JSDoc. */
export interface InvalidRenameTag {
  /** The name written in `@rename`. */
  name: string
  /**
   * Why the `@rename` tag is invalid:
   * - `not-path`: the name is not a chain of identifiers joined by `.`;
   * - `conflict`: the entry has another `@rename` tag with a different name.
   */
  reason: 'not-path' | 'conflict'
}

/** A redundant stability tag found on an entry's JSDoc. */
export interface RedundantStabilityTag {
  /** The redundant stability tag name. */
  tag: StabilityTag
  /** Why the stability tag is redundant. */
  reason: 'inherited' | 'duplicate' | 'shadowed'
}

/** JSDoc metadata extracted from an entry's declarations for rule checking. */
export interface JsDocMeta {
  /** Whether the entry is in the mandatory JSDoc scope. */
  required?: boolean
  /** Whether the primary public declaration (or first overload) carries documentation. */
  documented?: boolean
  /** Modifier tags (`@experimental`, `@internal`) that erroneously carry trailing text. */
  invalidModifierTags?: string[]
  /** `@param` or `@returns` tags that include a JSDoc `{type}` annotation. */
  typedTags?: string[]
  /** Invalid `@param` tags (unknown parameter, non-callable declaration, or repeated constructor parameter property). */
  invalidParamTags?: InvalidParamTag[]
  /** Redundant stability tags (inherited from container, duplicated, or shadowed by a higher-precedence tag). */
  redundantStabilityTags?: RedundantStabilityTag[]
  /** Whether the entry is an event (see {@link ApiEntry.event}). */
  isEvent?: boolean
  /** The raw value of the first `@dispatch` tag, if any. */
  eventDispatch?: string
  /** Whether an event declaration has a trailing `next` parameter. */
  eventHasNext?: boolean
  /** Whether the entry is a class member tagged `@internal` directly rather than through an internal class, whose name must start with an underscore. */
  underscoreRequired?: boolean
  /** The texts of the `@expandType` tags, as written and in source order. */
  expandTypes?: string[]
  /** The text of the first `@expand` tag, which is empty or a mode, if any. */
  expand?: string
  /** The references of the `@preventExpand` tags, as written and in source order. */
  preventExpands?: string[]
  /** Invalid `@expand`, `@expandType` and `@preventExpand` tags (see {@link InvalidExpandTag}). */
  invalidExpandTags?: InvalidExpandTag[]
  /** The name declared by the first valid `@instance` tag. */
  instance?: string
  /** Invalid `@instance` tags (see {@link InvalidInstanceTag}). */
  invalidInstanceTags?: InvalidInstanceTag[]
  /** The name declared by the first valid `@rename` tag. */
  rename?: string
  /** Invalid `@rename` tags (see {@link InvalidRenameTag}). */
  invalidRenameTags?: InvalidRenameTag[]
  /**
   * Whether the entry is tagged `@hidden`; an overloaded callable is hidden when all of its
   * overloads are tagged. It is not recorded for symbol-keyed members, which implement protocols.
   */
  hidden?: boolean
  /** The names of the members of an enum that are tagged `@hidden` while stable and not deprecated. */
  hiddenStableMembers?: string[]
}

/** A `@param` tag of an entry's documentation. */
export interface ApiDocParam {
  /** The parameter name as written, which may be a dotted path such as `options.timeout`. */
  name: string
  /** The description in Markdown, without the `-` separator. */
  text: string
}

/**
 * A type that the documentation of an entry shows, declared by an `@expandType` tag of the entry
 * or by an `@expand` tag of the type.
 */
export interface ApiDocExpand {
  /** The identifier of the type alias or interface, such as `cordis:Fiber.Settled`. */
  id: string
  /**
   * How the type is shown. Without a mode in the tag, an interface that a parameter of the
   * entry refers to is shown as a `list`, and another type as `code`.
   */
  mode: ExpandMode
  /**
   * The source text of its declarations, joined by blank lines, without their JSDoc comments
   * and the `export` and `declare` modifiers, and with the indentation of the declarations removed.
   */
  code: string
}

/** A block tag of an entry's documentation that has no dedicated field in {@link ApiDoc}. */
export interface ApiDocTag {
  /** The tag name without `@`, such as `remarks` or `throws`. */
  name: string
  /** The content of the tag in Markdown; an empty string when the tag carries no content. */
  text: string
}

/**
 * The documentation of an entry, taken from the JSDoc comment of its source declaration.
 *
 * Markdown fields contain the comment text with the comment margin (`*`) removed and
 * inline links (`{@link}`, `{@linkcode}`, `{@linkplain}`) rewritten as Markdown:
 *
 * - a reference to a non-internal entry or enum member becomes `[label](api:<id>)` with a
 *   label, and the autolink `<api:<id>>` without one (except for `{@linkplain}`), whose
 *   label is left to the consumer, such as the name of the entry in the documentation;
 * - a URL becomes `[label](url)`, or `<url>` without a label;
 * - an unresolved reference becomes its label without a link.
 *
 * The label is the text after `|` (or after the first whitespace) when present, or the
 * reference as written otherwise. A label taken from the reference, and every label of
 * `{@linkcode}`, is formatted as inline code; `{@linkplain}` labels are never formatted.
 * Inline links inside code spans and fenced code blocks are kept verbatim. The leading
 * reference of a `@see` tag is rendered like an inline link without a label.
 *
 * Fields without content are omitted.
 */
export interface ApiDoc {
  /** The summary prose before the first block tag. */
  summary?: string
  /** The text of the `@remarks` tags, joined by blank lines. */
  remarks?: string
  /** The `@param` tags, in source order. */
  params?: ApiDocParam[]
  /** The text of the first `@returns` (or `@return`) tag. */
  returns?: string
  /**
   * The `@see` tags, in source order. A leading reference (such as `@see Context.use`) is
   * resolved like an inline link without a label, and a leading URL becomes `<url>`.
   */
  see?: string[]
  /** The message of the `@deprecated` tag, when the tag carries one. */
  deprecated?: string
  /** The `@example` tags, as raw Markdown with inline links kept verbatim. */
  examples?: string[]
  /** The dispatch method declared by a valid `@dispatch` tag. */
  dispatch?: EventDispatch
  /**
   * The conventional name of an instance of a class or interface, declared by an `@instance`
   * tag, such as `ctx` for `Context`. Documentation names instance members after it, such as
   * `ctx.use`.
   */
  instance?: string
  /**
   * The name under which documentation shows the entry, declared by a `@rename` tag: a chain
   * of identifiers joined by `.` that replaces the last segment of its path, such as `std.timer`
   * on `Context#"std:timer"`, shown as `ctx.std.timer`. The identifier of the entry is unchanged.
   */
  rename?: string
  /**
   * The types declared by the `@expandType <reference> [mode]` tags of the entry, in source
   * order. A reference is resolved against the containers of the entry from the innermost one
   * (so `Settled` and `Fiber.Settled` on `Fiber#settled` both resolve to `Fiber.Settled`), or is
   * an entry id. The documentation of an entry contains the types of the tags of all its
   * declarations, and the documentation of an overload those of the tags of its own
   * declarations. A member expanded from an `extends` clause has the types of the member that
   * it is expanded from ({@link ApiEntry.origin}).
   */
  expands?: ApiDocExpand[]
  /**
   * The expansion of a type alias or interface declared by its own `@expand [mode]` tag: every
   * entry whose signature refers to the type shows it, except for the entries that prevent it
   * (see {@link preventExpands}). Its mode is `list` for an interface and `code` for a type
   * alias without a mode in the tag; the mode `list` applies only where a parameter refers to
   * the type.
   */
  expand?: ApiDocExpand
  /** The ids of the types whose own `@expand` tags the entry ignores, declared by `@preventExpand` tags. */
  preventExpands?: string[]
  /**
   * The ids of the event maps of a class or interface: the type arguments of the `EventEmitter`
   * types that it extends, such as `cordis:Fiber.Events` for `Fiber`, which extends
   * `Pick<EventEmitter<Fiber.Events>, 'on'>` (see {@link ApiEntry.event}).
   */
  events?: string[]
  /**
   * The other block tags, in source order, excluding the modifier tags `@experimental`,
   * `@internal` and `@hidden`, which are reflected in {@link ApiEntry.stability} and
   * {@link ApiEntry.hidden}, `@expand`, `@expandType`, `@preventExpand`, `@instance`,
   * `@rename` and the tags above.
   */
  tags?: ApiDocTag[]
}

/** A public overload of a callable entry. */
export interface ApiOverload {
  /** The signature of the overload, which is one line of {@link ApiEntry.signature}. */
  signature: string
  /**
   * The documentation of the overload's own JSDoc comment. It is omitted when the overload
   * has no JSDoc content, such as an overload that shares the contract documented on the
   * first overload; it is never copied from another overload or from an overridden member.
   */
  doc?: ApiDoc
  /**
   * Whether the overload is tagged `@deprecated` while the entry is not deprecated as a whole
   * (see {@link ApiEntry.deprecatedOverloads}).
   */
  deprecated?: boolean
  /**
   * Whether the overload is tagged `@hidden`, which omits its signature from the documentation.
   * The documentation of a hidden overload still applies to the overloads that share it.
   */
  hidden?: boolean
  /**
   * The parameters tagged `@hidden` in their own JSDoc, which the documentation omits; only the
   * trailing ones are recorded. Extracted only with the `docs` option of {@link extract}.
   */
  hiddenParams?: string[]
}

/** A non-internal member of an enum entry. */
export interface ApiEnumMember {
  /** The name of the member, such as `ACTIVE`. */
  name: string
  /** The initializer as written, such as `'host-module'`; absent for an implicit value. */
  value?: string
  /** The effective stability of the member, which may be inherited from the enum. */
  stability: Exclude<Stability, 'internal'>
  /** Whether the member or the enum is tagged with `@deprecated`. */
  deprecated?: boolean
  /** Whether the member is tagged `@hidden`, which omits it from the documentation. */
  hidden?: boolean
  /** The documentation of the member's own JSDoc comment. */
  doc?: ApiDoc
}

/** A declaration that is reachable from an entry point of a package. */
export interface ApiEntry {
  /** The unique identifier of the entry, such as `cordis:Context#use`. */
  id: string
  /** The module specifier of the entry point, such as `cordis`. */
  module: string
  /**
   * The workspace package that declares this entry when it augments another package's module.
   * An inherited member is declared by the package of the interface declaration whose `extends` clause contributes it.
   */
  package?: string
  /** Whether the declaring workspace package is marked `"private": true`. */
  private?: boolean
  /**
   * The path of the entry within the module, such as `Context#use`. A member with a computed key
   * is named by the key as written, such as `[Symbol.iterator]`, or by the static property of a
   * class that holds the unique symbol of the key, such as `Context#[Context.services]` for
   * `[symbols.services]` where `symbols.services` has the type `typeof Context.services`.
   */
  path: string
  /** The name of the entry, which is the last segment of the path, such as `use`. */
  name: string
  /** The syntactic kind of the entry. */
  kind: ApiKind
  /** The file of the primary declaration, relative to the workspace root. */
  file: string
  /** The 1-based line of the primary declaration. */
  line: number
  /**
   * The 1-based last line of the primary declaration, including the overloads and the
   * implementation that directly follow it.
   */
  endLine: number
  /** The effective stability of the entry, which may be inherited from a container. */
  stability: Stability
  /** The stability tag of the entry itself, if any. */
  tag?: Exclude<Stability, 'stable'>
  /**
   * Whether the entry or one of its containers is tagged with `@deprecated`. An overloaded
   * callable is deprecated when all of its public overloads are; when only some of them are,
   * {@link deprecatedOverloads} lists them.
   */
  deprecated?: boolean
  /**
   * The signatures (lines of {@link signature}) of the deprecated public overloads, present
   * when some but not all of the overloads of an entry are tagged with `@deprecated`.
   */
  deprecatedOverloads?: string[]
  /**
   * Whether the entry is tagged `@hidden`, which omits it from the members that the
   * documentation of its container lists. An entry with {@link overloads} is hidden when all
   * of them are tagged; otherwise the tagged overloads are hidden. It is not part of the API: {@link diff} ignores it.
   * Extracted only with the `docs` option of {@link extract}.
   */
  hidden?: boolean
  /**
   * Whether the entry is an event: a method or property member of an event map, which is an
   * interface passed as the type argument of the `EventEmitter` of the package `cordis`, such as
   * `Events` in `Pick<EventEmitter<Events>, 'on'>`. Events dispatch rather than being called,
   * and require a valid `@dispatch` tag.
   */
  event?: boolean
  /** The normalized signature, excluding comments and implementations. */
  signature: string
  /**
   * The source text of the declarations of a type alias, joined by blank lines, without their
   * JSDoc comments and the `export` and `declare` modifiers, and with the indentation of the
   * declarations removed (see {@link ApiDocExpand.code}). Extracted only with the `docs` option
   * of {@link extract}; {@link diff} ignores it.
   */
  code?: string
  /**
   * The public overloads, in declaration order, when the entry has more than one distinct
   * public signature (implementation signatures excluded). Extracted only with the `docs`
   * option of {@link extract}.
   */
  overloads?: ApiOverload[]
  /**
   * The trailing parameters of the signature of an entry without {@link overloads} tagged
   * `@hidden` in their own JSDoc, which the documentation omits (see {@link ApiOverload.hiddenParams}).
   * Extracted only with the `docs` option of {@link extract}; {@link diff} ignores it.
   */
  hiddenParams?: string[]
  /**
   * The names in {@link signature} that refer to non-internal entries or enum members, mapped to
   * their identifiers, such as `{ "Settled": "cordis:Fiber.Settled" }`. A dotted name, such as
   * `Http.RequestConfig`, is mapped as a whole when it refers to an entry, and its prefixes are
   * mapped when they do. Extracted only with the `docs` option of {@link extract}; {@link diff}
   * ignores it.
   */
  references?: Record<string, string>
  /**
   * The defaults of the type parameters of the generic types named in {@link signature} with
   * type arguments, by name as written, with `null` for a parameter without a default, such as
   * `{ "Fiber": ["any"], "AsyncGenerator": ["unknown", "any", "any"] }`. Only types with a
   * default are recorded. Extracted only with the `docs` option of {@link extract};
   * {@link diff} ignores it.
   */
  typeDefaults?: Record<string, (string | null)[]>
  /**
   * The non-internal members of an enum, in declaration order. Extracted only with the `docs`
   * option of {@link extract}; {@link diff} ignores it, as the signature contains the members.
   */
  members?: ApiEnumMember[]
  /**
   * Whether this member is declared in a module augmentation (a `declare module '<specifier>'`
   * block of a module file), by its own declarations or by the `extends` clause that it is
   * expanded from, such as `Context#fiber` and `Context#effect` declared in `fiber.ts`. The
   * documentation of its container omits it, as the module that declares it documents it.
   * It is not part of the API: {@link diff} ignores it. Extracted only with the `docs` option
   * of {@link extract}.
   */
  augmented?: boolean
  /**
   * The identifier of the member that this member is expanded from (see {@link inherited}), such
   * as `@cordisjs/timer:TimerService#timeout` for `cordis:Context#timeout` expanded from
   * `Pick<TimerService, 'timeout'>`, when it is a non-internal entry. It is not part of the API:
   * {@link diff} ignores it. Extracted only with the `docs` option of {@link extract}.
   */
  origin?: string
  /** Whether this member was expanded from an `interface extends` clause. */
  inherited?: boolean
  /** Whether this top-level declaration is exported only via `export default`, not as a named export. */
  defaultOnly?: boolean
  /** JSDoc metadata used by {@link check}. */
  jsdoc?: JsDocMeta
  /**
   * The documentation of the entry. It is not part of the API: {@link diff} ignores it.
   * Extracted only with the `docs` option of {@link extract}.
   *
   * The source declaration is the first declaration of the entry that carries JSDoc content
   * (summary or a block tag other than `@experimental` and `@internal`):
   *
   * - for overloaded callables, the first public overload carrying content, which documents
   *   the shared contract (see {@link ApiEntry.overloads} for the documentation of each overload);
   * - for members expanded from `extends` clauses (including `Pick` and other mapped types),
   *   the declaration of the original member;
   * - for class members without content that override a base class or implemented interface
   *   member, the documentation of that member, searched recursively.
   */
  doc?: ApiDoc
  /** Unexported or `@internal` same-package symbols referenced by this entry's public signature. */
  forgottenExports?: string[]
  /** External or workspace packages referenced by this entry's public signature without being declared in `dependencies`, `peerDependencies`, or `optionalDependencies`. */
  undeclaredTypeDependencies?: string[]
  /** Top-level parameters with mutable array types (`T[]` or `Array<T>`). */
  mutableArrayParams?: string[]
  /** Whether this class member carries a redundant `public` modifier. */
  redundantPublic?: boolean
}

/** A cross-package access to a `private` member or `@internal` API declared in another workspace package. */
export interface InternalAccess {
  /** Whether the target is a `private` member or an `@internal` API. */
  kind: 'private' | 'internal'
  /** The target API identifier, such as `cordis:ReflectService#store`. */
  target: string
  /** The workspace package performing the access. */
  sourcePackage: string
  /** The workspace package declaring the target. */
  targetPackage: string
  /** The source file performing the access, relative to the workspace root. */
  file: string
  /** The 1-based line of the access. */
  line: number
}

/** A cross-package usage of a workspace-declared `@deprecated` API in non-deprecated source code. */
export interface DeprecatedUsage {
  /** The identifier of the deprecated API, such as `cordis:Fiber#await`. */
  target: string
  /** The workspace package performing the usage. */
  sourcePackage: string
  /** The source file where the usage occurs, relative to the workspace root. */
  file: string
  /** The 1-based line where the usage occurs. */
  line: number
}

/** A `// api-catalog:` directive comment extracted from workspace source code. */
export interface Directive {
  /** The source file containing the directive, relative to the workspace root. */
  file: string
  /** The 1-based line of the directive comment. */
  line: number
  /** The 1-based line of the next non-comment code token targeted by the directive, if any. */
  targetLine?: number
  /** The directive modifier, when syntactically valid. */
  kind?: 'allow' | 'expect'
  /** The rule names listed in the directive, when syntactically valid. */
  rules?: string[]
  /** The raw text after `// api-catalog:`, recorded when the directive is malformed. */
  raw?: string
}

/** The API entries of a workspace. */
export interface Catalog {
  /** The version of the catalog format. */
  schemaVersion: typeof SCHEMA_VERSION
  /** The version of TypeScript that produced the signatures. */
  typescript: string
  /** The entries, sorted by identifier. */
  entries: ApiEntry[]
  /** Cross-package accesses to `private` members or `@internal` APIs, sorted by location. */
  internalAccesses?: InternalAccess[]
  /** Usages of workspace `@deprecated` APIs in non-deprecated source code, sorted by location. */
  deprecatedUsages?: DeprecatedUsage[]
  /** `// api-catalog:` directive comments found in workspace source files, sorted by location. */
  directives?: Directive[]
}

/** The version of the documentation catalog format. */
export const DOCS_SCHEMA_VERSION = 2

/**
 * An entry of the documentation catalog: the fields of {@link ApiEntry} needed to render its
 * reference, whose `file` is relative to the root of the repository.
 */
export type DocsEntry = Pick<
  ApiEntry,
  | 'id' | 'module' | 'package' | 'path' | 'name' | 'kind' | 'file' | 'line' | 'endLine'
  | 'stability' | 'tag' | 'deprecated' | 'hidden' | 'event' | 'augmented' | 'origin' | 'signature' | 'code' | 'references' | 'typeDefaults' | 'overloads' | 'hiddenParams' | 'members' | 'inherited' | 'defaultOnly' | 'doc'
>

/**
 * The catalog consumed by the documentation site, written to `docs/.release/api-catalog.json`.
 * It contains the non-internal entries of all packages of a workspace, including packages marked `"private": true`.
 */
export interface DocsCatalog {
  /** The version of the documentation catalog format. */
  schema_version: typeof DOCS_SCHEMA_VERSION
  /** The commit of the source repository from which the catalog was generated. */
  source_commit: string
  /** The entries, keyed and sorted by identifier. */
  entries: Record<string, DocsEntry>
}
