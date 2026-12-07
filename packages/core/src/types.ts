/**
 * The version of the catalog format. A catalog with a different version
 * cannot be compared with a catalog of this version.
 */
export const SCHEMA_VERSION = 2

/**
 * The stability of an API entry.
 *
 * - `stable`: neither the entry nor its containers have a stability tag.
 * - `experimental`: the entry or its container is tagged with `@experimental`.
 * - `deprecated`: the entry or its container is tagged with `@deprecated`.
 * - `internal`: the entry or its container is tagged with `@internal`.
 */
export type Stability = 'stable' | 'experimental' | 'deprecated' | 'internal'

/** The dispatch mode of an event declared on `Events`. */
export type EventMode = 'emit' | 'parallel' | 'serial' | 'bail' | 'waterfall'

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
  reason: 'unknown' | 'non-callable' | 'param-property'
}

/** A redundant stability tag found on an entry's JSDoc. */
export interface RedundantStabilityTag {
  /** The redundant stability tag name. */
  tag: Exclude<Stability, 'stable'>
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
  /** Whether the entry is an event declaration on an `Events` interface. */
  isEvent?: boolean
  /** The raw `@mode` tag value on an event declaration, if any. */
  eventMode?: string
  /** Whether an event declaration has a trailing `next` parameter. */
  eventHasNext?: boolean
  /** Whether the entry is an underscore-prefixed member on a non-internal class (requiring `private` rather than `@internal`). */
  privateRequired?: boolean
}

/** A declaration that is reachable from an entry point of a package. */
export interface ApiEntry {
  /** The unique identifier of the entry, such as `cordis:Context#use`. */
  id: string
  /** The module specifier of the entry point, such as `cordis`. */
  module: string
  /** The workspace package that declares this entry when it augments another package's module. */
  package?: string
  /** Whether the declaring workspace package is marked `"private": true`. */
  private?: boolean
  /** The path of the entry within the module, such as `Context#use`. */
  path: string
  /** The name of the entry, which is the last segment of the path, such as `use`. */
  name: string
  /** The syntactic kind of the entry. */
  kind: ApiKind
  /** The file of the primary declaration, relative to the workspace root. */
  file: string
  /** The 1-based line of the primary declaration. */
  line: number
  /** The effective stability of the entry, which may be inherited from a container. */
  stability: Stability
  /** The stability tag of the entry itself, if any. */
  tag?: Exclude<Stability, 'stable'>
  /** The normalized signature, excluding comments and implementations. */
  signature: string
  /** Whether this member was expanded from an `interface extends` clause. */
  inherited?: boolean
  /** Whether this top-level declaration is exported only via `export default`, not as a named export. */
  defaultOnly?: boolean
  /** JSDoc metadata used by {@link check}. */
  jsdoc?: JsDocMeta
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
