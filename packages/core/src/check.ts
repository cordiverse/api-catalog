import type { ApiEntry, ApiKind, Catalog, EventMode } from './types.ts'

/** The rule violated by a {@link CheckIssue}. */
export type CheckRule =
  | 'missing-internal'
  | 'no-internal-member'
  | 'missing-jsdoc'
  | 'invalid-tag-position'
  | 'jsdoc-param-type'
  | 'event-mode'
  | 'forgotten-export'

/** A violation found by {@link check}. */
export interface CheckIssue {
  /** The rule that was violated. */
  rule: CheckRule
  /** The entry that violates the rule. */
  entry: ApiEntry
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
    issues.push({ rule, entry, message, key: `${entry.id}\0${rule}\0${detail}` })
  }

  if (UNDERSCORE_KINDS.has(entry.kind) && entry.name.startsWith('_') && entry.stability !== 'internal') {
    add('missing-internal', `${entry.kind} ${entry.id} has a name that starts with an underscore; make it private/unexported or tag it with @internal.`)
  }

  const jsdoc = entry.jsdoc
  if (jsdoc) {
    if (jsdoc.internalClassMember) {
      add('no-internal-member', `${entry.kind} ${entry.id} is a class member tagged with @internal; use private instead.`)
    }
    if (jsdoc.required && !jsdoc.documented) {
      add('missing-jsdoc', `${entry.kind} ${entry.id} is missing required JSDoc documentation.`)
    }
    for (const tag of jsdoc.invalidModifierTags ?? []) {
      add('invalid-tag-position', `${entry.kind} ${entry.id} has text after modifier tag @${tag}; place summary prose before the tag.`, tag)
    }
    for (const tag of jsdoc.typedTags ?? []) {
      add('jsdoc-param-type', `${entry.kind} ${entry.id} includes a JSDoc type annotation in ${tag}; omit types in JSDoc tags.`, tag)
    }
    if (jsdoc.isEvent) {
      if (!jsdoc.eventMode) {
        add('event-mode', `event ${entry.id} is missing an @mode tag (emit, parallel, serial, bail or waterfall).`)
      } else if (!EVENT_MODES.has(jsdoc.eventMode)) {
        add('event-mode', `event ${entry.id} has invalid @mode "${jsdoc.eventMode}"; expected emit, parallel, serial, bail or waterfall.`)
      } else if (jsdoc.eventHasNext && jsdoc.eventMode !== 'waterfall') {
        add('event-mode', `event ${entry.id} has a trailing "next" parameter but is tagged @mode ${jsdoc.eventMode}; expected @mode waterfall.`)
      } else if (!jsdoc.eventHasNext && jsdoc.eventMode === 'waterfall') {
        add('event-mode', `event ${entry.id} is tagged @mode waterfall but has no trailing "next" parameter.`)
      }
    }
  }

  for (const name of entry.forgottenExports ?? []) {
    add('forgotten-export', `${entry.kind} ${entry.id} references unexported symbol "${name}".`, name)
  }

  return issues
}

/**
 * Check a catalog against the API annotation and export rules:
 *
 * - `missing-internal`: underscore-prefixed classes, functions, methods and properties must be private/unexported or tagged with `@internal`.
 * - `no-internal-member`: class members on non-internal classes must use `private` instead of `@internal`.
 * - `missing-jsdoc`: public runtime APIs and `Context`/`Events` members must carry JSDoc documentation.
 * - `invalid-tag-position`: `@experimental` and `@internal` modifier tags must not carry trailing text.
 * - `jsdoc-param-type`: `@param` and `@returns` tags must omit JSDoc `{type}` annotations.
 * - `event-mode`: `Events` members must carry a valid `@mode` matching their signature.
 * - `forgotten-export`: same-package symbols referenced by public signatures must be exported.
 *
 * When a base catalog is given, an issue is exempt if the base catalog reports
 * the same issue for the same entry.
 */
export function check(head: Catalog, base?: Catalog): CheckIssue[] {
  const baseKeys = new Set<string>()
  if (base) {
    for (const entry of base.entries) {
      for (const issue of getEntryIssues(entry)) baseKeys.add(issue.key)
    }
  }
  const issues: CheckIssue[] = []
  for (const entry of head.entries) {
    for (const { key, rule, message } of getEntryIssues(entry)) {
      if (baseKeys.has(key)) continue
      issues.push({ rule, entry, message })
    }
  }
  return issues
}
