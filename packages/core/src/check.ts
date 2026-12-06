import type { ApiEntry, ApiKind, Catalog, EventMode, PrivateAccess } from './types.ts'

/** The rule violated by a {@link CheckIssue}. */
export type CheckRule =
  | 'exposed-underscore'
  | 'missing-jsdoc'
  | 'invalid-tag-position'
  | 'redundant-jsdoc-type'
  | 'invalid-event-mode'
  | 'forgotten-export'
  | 'cross-package-private'

/** A violation found by {@link check}. */
export interface CheckIssue {
  /** The rule that was violated. */
  rule: CheckRule
  /** The identifier of the API entry or target member involved in the violation. */
  id: string
  /** The file where the violation occurs, relative to the workspace root. */
  file: string
  /** The 1-based line where the violation occurs. */
  line: number
  /** The entry that violates the rule, when the issue belongs to a catalog entry. */
  entry?: ApiEntry
  /** A human-readable description of the violation. */
  message: string
}

const UNDERSCORE_KINDS = new Set<ApiKind>(['class', 'function', 'method', 'property'])
const EVENT_MODES = new Set<string>(['emit', 'parallel', 'serial', 'bail', 'waterfall'] satisfies EventMode[])

interface RawIssue extends CheckIssue {
  key: string
}

function getEntryIssues(entry: ApiEntry): RawIssue[] {
  if (entry.inherited) return []
  const issues: RawIssue[] = []
  const add = (rule: CheckRule, message: string, detail = '') => {
    issues.push({ rule, id: entry.id, file: entry.file, line: entry.line, entry, message, key: `${entry.id}\0${rule}\0${detail}` })
  }

  if (UNDERSCORE_KINDS.has(entry.kind) && entry.name.startsWith('_') && entry.stability !== 'deprecated' && entry.tag !== 'experimental') {
    if (entry.jsdoc?.privateRequired) {
      add('exposed-underscore', `${entry.kind} ${entry.id} has a name that starts with an underscore; make it private or tag it with @experimental or @deprecated.`)
    } else if (entry.stability !== 'internal') {
      add('exposed-underscore', `${entry.kind} ${entry.id} has a name that starts with an underscore; make it private/unexported or tag it with @internal, @experimental or @deprecated.`)
    }
  }

  const jsdoc = entry.jsdoc
  if (jsdoc) {
    if (jsdoc.required && !jsdoc.documented) {
      add('missing-jsdoc', `${entry.kind} ${entry.id} is missing required JSDoc documentation.`)
    }
    for (const tag of jsdoc.invalidModifierTags ?? []) {
      add('invalid-tag-position', `${entry.kind} ${entry.id} has text after modifier tag @${tag}; place summary prose before the tag.`, tag)
    }
    for (const tag of jsdoc.typedTags ?? []) {
      add('redundant-jsdoc-type', `${entry.kind} ${entry.id} includes a JSDoc type annotation in ${tag}; omit types in JSDoc tags.`, tag)
    }
    if (jsdoc.isEvent) {
      if (!jsdoc.eventMode) {
        add('invalid-event-mode', `event ${entry.id} is missing an @mode tag (emit, parallel, serial, bail or waterfall).`)
      } else if (!EVENT_MODES.has(jsdoc.eventMode)) {
        add('invalid-event-mode', `event ${entry.id} has invalid @mode "${jsdoc.eventMode}"; expected emit, parallel, serial, bail or waterfall.`)
      } else if (jsdoc.eventHasNext && jsdoc.eventMode !== 'waterfall') {
        add('invalid-event-mode', `event ${entry.id} has a trailing "next" parameter but is tagged @mode ${jsdoc.eventMode}; expected @mode waterfall.`)
      } else if (!jsdoc.eventHasNext && jsdoc.eventMode === 'waterfall') {
        add('invalid-event-mode', `event ${entry.id} is tagged @mode waterfall but has no trailing "next" parameter.`)
      }
    }
  }

  for (const name of entry.forgottenExports ?? []) {
    add('forgotten-export', `${entry.kind} ${entry.id} references unexported symbol "${name}".`, name)
  }

  return issues
}

function getPrivateAccessIssue(access: PrivateAccess): RawIssue {
  return {
    rule: 'cross-package-private',
    id: access.target,
    file: access.file,
    line: access.line,
    message: `cross-package access to private member ${access.target} from ${access.sourcePackage}.`,
    key: `${access.file}\0cross-package-private\0${access.target}`,
  }
}

/**
 * Check a catalog against the API annotation and export rules:
 *
 * - `exposed-underscore`: underscore-prefixed classes, functions, methods and properties must be private/unexported, tagged with `@deprecated` or directly with `@experimental`, or (outside non-internal class members) tagged with `@internal`.
 * - `missing-jsdoc`: public runtime APIs and `Context`/`Events` members must carry JSDoc documentation.
 * - `invalid-tag-position`: `@experimental` and `@internal` modifier tags must not carry trailing text.
 * - `redundant-jsdoc-type`: `@param` and `@returns` tags must omit JSDoc `{type}` annotations.
 * - `invalid-event-mode`: `Events` members must carry a valid `@mode` matching their signature.
 * - `forgotten-export`: same-package symbols referenced by public signatures must be exported.
 * - `cross-package-private`: workspace packages must not access `private` members of another workspace package via bracket notation.
 *
 * When a base catalog is given, an issue is exempt if the base catalog reports
 * the same issue for the same entry or file/target.
 */
export function check(head: Catalog, base?: Catalog): CheckIssue[] {
  const baseKeys = new Set<string>()
  if (base) {
    for (const entry of base.entries) {
      for (const issue of getEntryIssues(entry)) baseKeys.add(issue.key)
    }
    for (const access of base.privateAccesses ?? []) {
      baseKeys.add(getPrivateAccessIssue(access).key)
    }
  }
  const issues: CheckIssue[] = []
  for (const entry of head.entries) {
    for (const { key, ...issue } of getEntryIssues(entry)) {
      if (baseKeys.has(key)) continue
      issues.push(issue)
    }
  }
  for (const access of head.privateAccesses ?? []) {
    const { key, ...issue } = getPrivateAccessIssue(access)
    if (baseKeys.has(key)) continue
    issues.push(issue)
  }
  return issues
}
