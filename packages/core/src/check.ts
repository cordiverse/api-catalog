import type { ApiEntry, ApiKind, Catalog, DeprecatedUsage, EventDispatch, InternalAccess } from './types.ts'

/** A check rule that can be targeted by `// api-catalog:` directives. */
export type SuppressibleCheckRule =
  | 'exposed-underscore'
  | 'missing-jsdoc'
  | 'invalid-tag-position'
  | 'redundant-jsdoc-type'
  | 'invalid-param-tag'
  | 'redundant-stability-tag'
  | 'invalid-event-dispatch'
  | 'forgotten-export'
  | 'undeclared-type-dependency'
  | 'cross-package-internal'
  | 'mutable-array-param'
  | 'deprecated-usage'
  | 'redundant-public'
  | 'invalid-expand-tag'
  | 'invalid-instance-tag'
  | 'invalid-rename-tag'
  | 'hidden-stable'

/** The rule violated by a {@link CheckIssue}. */
export type CheckRule =
  | SuppressibleCheckRule
  | 'invalid-directive'
  | 'unfulfilled-expect'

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
  /**
   * A human-readable description of the violation. Code identifiers, package names, rule names
   * and JSDoc tags are wrapped in Markdown code spans.
   */
  message: string
}

const UNDERSCORE_KINDS = new Set<ApiKind>(['class', 'function', 'method', 'property'])
const DISPATCH_METHODS = new Set<string>(['emit', 'emitAsync', 'bail', 'bailAsync', 'cascade'] satisfies EventDispatch[])
const SUPPRESSIBLE_RULES = new Set<string>([
  'exposed-underscore',
  'missing-jsdoc',
  'invalid-tag-position',
  'redundant-jsdoc-type',
  'invalid-param-tag',
  'redundant-stability-tag',
  'invalid-event-dispatch',
  'forgotten-export',
  'undeclared-type-dependency',
  'cross-package-internal',
  'mutable-array-param',
  'deprecated-usage',
  'redundant-public',
  'invalid-expand-tag',
  'invalid-instance-tag',
  'invalid-rename-tag',
  'hidden-stable',
] satisfies SuppressibleCheckRule[])

interface RawIssue extends CheckIssue {
  key: string
}

function code(text: string) {
  const fence = text.includes('`') ? '``' : '`'
  return `${fence}${text}${fence}`
}

function codeTag(name: string) {
  return code(`@${name}`)
}

function getEntryIssues(entry: ApiEntry): RawIssue[] {
  if (entry.inherited) return []
  const issues: RawIssue[] = []
  const add = (rule: CheckRule, message: string, detail = '') => {
    issues.push({ rule, id: entry.id, file: entry.file, line: entry.line, entry, message, key: `${entry.id}\0${rule}\0${detail}` })
  }

  if (UNDERSCORE_KINDS.has(entry.kind) && entry.name.startsWith('_') && !entry.deprecated && entry.tag !== 'experimental' && entry.stability !== 'internal') {
    add('exposed-underscore', `${entry.kind} ${code(entry.id)} has a name that starts with an underscore; make it private/unexported or tag it with ${codeTag('internal')}, ${codeTag('experimental')} or ${codeTag('deprecated')}.`)
  }
  if (entry.jsdoc?.underscoreRequired && !entry.name.startsWith('_')) {
    add('exposed-underscore', `${entry.kind} ${code(entry.id)} is tagged with ${codeTag('internal')} but has a name that does not start with an underscore; prefix its name with an underscore.`, 'missing')
  }

  const jsdoc = entry.jsdoc
  if (jsdoc) {
    if (jsdoc.required && !jsdoc.documented) {
      add('missing-jsdoc', `${entry.kind} ${code(entry.id)} is missing required JSDoc documentation.`)
    }
    for (const tag of jsdoc.invalidModifierTags ?? []) {
      add('invalid-tag-position', `${entry.kind} ${code(entry.id)} has text after modifier tag ${codeTag(tag)}; place summary prose before the tag.`, tag)
    }
    for (const tag of jsdoc.typedTags ?? []) {
      add('redundant-jsdoc-type', `${entry.kind} ${code(entry.id)} includes a JSDoc type annotation in ${code(tag)}; omit types in JSDoc tags.`, tag)
    }
    for (const item of jsdoc.invalidParamTags ?? []) {
      const msg = item.reason === 'non-callable'
        ? `${entry.kind} ${code(entry.id)} has ${codeTag('param')} ${code(item.name)} on a non-callable declaration.`
        : item.reason === 'param-property'
          ? `${entry.kind} ${code(entry.id)} repeats parameter property ${code(item.name)} in constructor ${codeTag('param')}; document it on the parameter property instead.`
          : item.reason === 'hidden-not-trailing'
            ? `${entry.kind} ${code(entry.id)} hides parameter ${code(item.name)}, which a parameter that is not hidden follows; only trailing parameters can be hidden.`
          : `${entry.kind} ${code(entry.id)} documents unknown parameter ${code(item.name)} in ${codeTag('param')}.`
      add('invalid-param-tag', msg, `${item.reason}:${item.name}`)
    }
    for (const item of jsdoc.redundantStabilityTags ?? []) {
      const msg = item.reason === 'inherited'
        ? `${entry.kind} ${code(entry.id)} repeats ${codeTag(item.tag)} which is already inherited from its container.`
        : item.reason === 'duplicate'
          ? `${entry.kind} ${code(entry.id)} specifies ${codeTag(item.tag)} more than once.`
          : `${entry.kind} ${code(entry.id)} has ${codeTag(item.tag)} shadowed by a higher-precedence stability tag.`
      add('redundant-stability-tag', msg, `${item.reason}:${item.tag}`)
    }
    for (const item of jsdoc.invalidExpandTags ?? []) {
      const tag = `${entry.kind} ${code(entry.id)} has ${codeTag(item.tag)} ${code(item.name)}`
      const msg = {
        'unresolved': `${tag}, which does not resolve to an entry.`,
        'not-type': `${tag}, which is not a type alias or interface.`,
        'invalid-mode': `${tag}, whose mode is not code, list or section.`,
        'not-interface': `${tag}, whose mode applies only to an interface.`,
        'no-parameter': `${tag}, whose mode list requires a parameter of that type.`,
        'not-declaration': `${tag}, which applies only to a type alias or interface; use ${codeTag('expandType')} <reference> to expand a type in the documentation of an entry.`,
        'not-expanded': `${tag}, which names a type without an ${codeTag('expand')} tag.`,
      }[item.reason]
      add('invalid-expand-tag', msg, `${item.tag}:${item.reason}:${item.name}`)
    }
    for (const item of jsdoc.invalidInstanceTags ?? []) {
      const msg = item.reason === 'not-identifier'
        ? `${entry.kind} ${code(entry.id)} has ${codeTag('instance')} ${code(item.name)}, which is not an identifier.`
        : item.reason === 'not-class'
          ? `${entry.kind} ${code(entry.id)} has ${codeTag('instance')} ${code(item.name)}, which applies only to classes and interfaces.`
          : `${entry.kind} ${code(entry.id)} has ${codeTag('instance')} ${code(item.name)}, which conflicts with another ${codeTag('instance')} tag.`
      add('invalid-instance-tag', msg, `${item.reason}:${item.name}`)
    }
    for (const item of jsdoc.invalidRenameTags ?? []) {
      const msg = item.reason === 'not-path'
        ? `${entry.kind} ${code(entry.id)} has ${codeTag('rename')} ${code(item.name)}, which is not a chain of identifiers joined by ".".`
        : `${entry.kind} ${code(entry.id)} has ${codeTag('rename')} ${code(item.name)}, which conflicts with another ${codeTag('rename')} tag.`
      add('invalid-rename-tag', msg, `${item.reason}:${item.name}`)
    }
    if (jsdoc.hidden && entry.stability === 'stable' && !entry.deprecated) {
      add('hidden-stable', `${entry.kind} ${code(entry.id)} is tagged ${codeTag('hidden')} but is neither experimental nor deprecated; tag it with ${codeTag('experimental')}, ${codeTag('deprecated')} or ${codeTag('internal')}, or remove ${codeTag('hidden')}.`)
    }
    for (const member of jsdoc.hiddenStableMembers ?? []) {
      add('hidden-stable', `enum member ${code(`${entry.id}.${member}`)} is tagged ${codeTag('hidden')} but is neither experimental nor deprecated; tag it with ${codeTag('experimental')}, ${codeTag('deprecated')} or ${codeTag('internal')}, or remove ${codeTag('hidden')}.`, member)
    }
    if (jsdoc.isEvent) {
      if (!jsdoc.eventDispatch) {
        add('invalid-event-dispatch', `event ${code(entry.id)} is missing an ${codeTag('dispatch')} tag (${['emit', 'emitAsync', 'bail', 'bailAsync', 'cascade'].map(code).join(', ')}).`)
      } else if (!DISPATCH_METHODS.has(jsdoc.eventDispatch)) {
        add('invalid-event-dispatch', `event ${code(entry.id)} has invalid ${codeTag('dispatch')} ${code(jsdoc.eventDispatch)}; expected ${['emit', 'emitAsync', 'bail', 'bailAsync', 'cascade'].map(code).join(', ')}.`)
      } else if (jsdoc.eventHasNext && jsdoc.eventDispatch !== 'cascade') {
        add('invalid-event-dispatch', `event ${code(entry.id)} has a trailing ${code('next')} parameter but is tagged ${codeTag('dispatch')} ${code(jsdoc.eventDispatch)}; expected ${codeTag('dispatch')} ${code('cascade')}.`)
      } else if (!jsdoc.eventHasNext && jsdoc.eventDispatch === 'cascade') {
        add('invalid-event-dispatch', `event ${code(entry.id)} is tagged ${codeTag('dispatch')} ${code('cascade')} but has no trailing ${code('next')} parameter.`)
      }
    }
  }

  for (const name of entry.forgottenExports ?? []) {
    add('forgotten-export', `${entry.kind} ${code(entry.id)} references unexported symbol ${code(name)}.`, name)
  }

  for (const dep of entry.undeclaredTypeDependencies ?? []) {
    add('undeclared-type-dependency', `${entry.kind} ${code(entry.id)} references type from undeclared dependency ${code(dep)}.`, dep)
  }

  for (const param of entry.mutableArrayParams ?? []) {
    add('mutable-array-param', `${entry.kind} ${code(entry.id)} has mutable array parameter ${code(param)}; use a readonly array type instead.`, param)
  }

  if (entry.redundantPublic) {
    add('redundant-public', `${entry.kind} ${code(entry.id)} has a redundant ${code('public')} modifier.`)
  }

  return issues
}

function getInternalAccessIssue(access: InternalAccess): RawIssue {
  const kindLabel = access.kind === 'private' ? 'private member' : `${codeTag('internal')} API`
  return {
    rule: 'cross-package-internal',
    id: access.target,
    file: access.file,
    line: access.line,
    message: `cross-package access to ${kindLabel} ${code(access.target)} from ${code(access.sourcePackage)}.`,
    key: `${access.file}\0cross-package-internal\0${access.target}`,
  }
}

function getDeprecatedUsageIssue(usage: DeprecatedUsage): RawIssue {
  return {
    rule: 'deprecated-usage',
    id: usage.target,
    file: usage.file,
    line: usage.line,
    message: `usage of deprecated API ${code(usage.target)} in ${code(usage.sourcePackage)}.`,
    key: `${usage.file}\0deprecated-usage\0${usage.target}`,
  }
}

function evaluateCatalog(catalog: Catalog): RawIssue[] {
  const raw: RawIssue[] = []
  const entryByLine = new Map<string, ApiEntry>()
  for (const entry of catalog.entries) {
    if (!entry.inherited) {
      const locKey = `${entry.file}\0${entry.line}`
      if (!entryByLine.has(locKey)) entryByLine.set(locKey, entry)
    }
    raw.push(...getEntryIssues(entry))
  }
  for (const access of catalog.internalAccesses ?? []) {
    raw.push(getInternalAccessIssue(access))
  }
  for (const usage of catalog.deprecatedUsages ?? []) {
    raw.push(getDeprecatedUsageIssue(usage))
  }

  const directives = catalog.directives
  if (!directives?.length) return raw

  const matchedRuleLocations = new Set<string>()
  for (const issue of raw) {
    matchedRuleLocations.add(`${issue.file}\0${issue.line}\0${issue.rule}`)
  }

  const suppressed = new Set<string>()
  const directiveIssues: RawIssue[] = []

  for (const directive of directives) {
    if (!directive.kind || !directive.rules) {
      directiveIssues.push({
        rule: 'invalid-directive',
        id: 'api-catalog',
        file: directive.file,
        line: directive.line,
        message: `invalid api-catalog directive ${code(directive.raw ?? '')}; expected ${code('allow(...)')} or ${code('expect(...)')}.`,
        key: `${directive.file}\0invalid-directive\0${directive.raw ?? ''}`,
      })
      continue
    }

    const validRules: string[] = []
    for (const rule of directive.rules) {
      if (!SUPPRESSIBLE_RULES.has(rule)) {
        directiveIssues.push({
          rule: 'invalid-directive',
          id: 'api-catalog',
          file: directive.file,
          line: directive.line,
          message: `unknown rule ${code(rule)} in api-catalog directive.`,
          key: `${directive.file}\0invalid-directive\0unknown:${rule}`,
        })
      } else {
        validRules.push(rule)
      }
    }

    if (directive.targetLine === undefined) {
      directiveIssues.push({
        rule: 'invalid-directive',
        id: 'api-catalog',
        file: directive.file,
        line: directive.line,
        message: 'api-catalog directive has no following code line.',
        key: `${directive.file}\0invalid-directive\0eof`,
      })
      continue
    }

    const entryAtTarget = entryByLine.get(`${directive.file}\0${directive.targetLine}`)
    for (const rule of validRules) {
      const targetKey = `${directive.file}\0${directive.targetLine}\0${rule}`
      suppressed.add(targetKey)
      if (directive.kind === 'expect' && !matchedRuleLocations.has(targetKey)) {
        const targetId = entryAtTarget?.id ?? `expect(${rule})`
        directiveIssues.push({
          rule: 'unfulfilled-expect',
          id: targetId,
          file: directive.file,
          line: directive.line,
          ...(entryAtTarget ? { entry: entryAtTarget } : {}),
          message: `expected rule ${code(rule)} on line ${directive.targetLine} was not triggered.`,
          key: `${entryAtTarget ? entryAtTarget.id : `${directive.file}\0${directive.targetLine}`}\0unfulfilled-expect\0${rule}`,
        })
      }
    }
  }

  return [
    ...raw.filter(issue => !suppressed.has(`${issue.file}\0${issue.line}\0${issue.rule}`)),
    ...directiveIssues,
  ]
}

/**
 * Check a catalog against the API annotation and export rules:
 *
 * - `exposed-underscore`: underscore-prefixed classes, functions, methods and properties must be private/unexported or tagged with `@internal`, `@deprecated` or directly with `@experimental`; class members tagged directly with `@internal` (except symbol-keyed members) must be underscore-prefixed.
 * - `missing-jsdoc`: public runtime APIs and `Context`/`Events` members must carry JSDoc documentation.
 * - `invalid-tag-position`: `@experimental`, `@internal` and `@hidden` modifier tags must not carry trailing text.
 * - `redundant-jsdoc-type`: `@param` and `@returns` tags must omit JSDoc `{type}` annotations.
 * - `invalid-param-tag`: `@param` tags must refer to existing parameters on callable declarations and must not repeat `public`/`protected` constructor parameter properties; a parameter tagged `@hidden` in its own JSDoc must be followed only by hidden parameters.
 * - `redundant-stability-tag`: stability tags (`@experimental`, `@deprecated`, `@internal`) must not be duplicated or redundantly repeated from a container, and `@experimental` must not be shadowed by `@internal` on the same declaration; `@deprecated` may combine with `@experimental` or `@internal`.
 * - `invalid-expand-tag`: `@expandType <reference> [mode]` must reference a type alias or interface with a valid mode (`list` and `section` for interfaces, `list` for the type of a parameter); `@expand [mode]` must be placed on a type alias or interface; `@preventExpand <reference>` must reference a type with an `@expand` tag.
 * - `invalid-instance-tag`: `@instance` tags must name an identifier on a class or interface, and the tags of an entry must not name different identifiers.
 * - `invalid-rename-tag`: `@rename` tags must name a chain of identifiers joined by `.`, and the tags of an entry must not name different chains.
 * - `hidden-stable`: entries and enum members tagged `@hidden` must be experimental or deprecated; an overloaded callable is checked only when all of its overloads are tagged, and symbol-keyed members are exempt.
 * - `invalid-event-dispatch`: events (see {@link ApiEntry.event}) must carry a valid `@dispatch`; `cascade` dispatches exactly the events whose last parameter is `next`.
 * - `forgotten-export`: same-package symbols referenced by public signatures must be exported (and not `@internal`), except non-recursive file-private type aliases (whose referenced types are still checked recursively).
 * - `undeclared-type-dependency`: external or workspace packages referenced by a non-private package's public signatures must be listed in its `dependencies`, `peerDependencies` or `optionalDependencies`.
 * - `cross-package-internal`: workspace packages must not access `private` members or `@internal` APIs declared in another workspace package.
 * - `mutable-array-param`: callables must use readonly array types rather than mutable `T[]` or `Array<T>` in top-level non-rest parameters unless mutated, assigned to a mutable array target, or passed to a mutable array parameter.
 * - `deprecated-usage`: non-deprecated workspace source code must not access `@deprecated` APIs declared in another workspace package.
 * - `redundant-public`: class members (and constructor parameter properties that already carry `readonly` or `override`) must omit the redundant `public` modifier.
 * - `invalid-directive`: `// api-catalog:` directive comments must have valid syntax, known rule names and a following code line.
 * - `unfulfilled-expect`: `// api-catalog: expect(...)` directives must match an issue of each listed rule on the targeted code line.
 *
 * When a base catalog is given, an issue is exempt if the base catalog reports
 * the same issue for the same entry or file/target.
 */
export function check(head: Catalog, base?: Catalog): CheckIssue[] {
  const baseKeys = new Set<string>()
  if (base) {
    for (const issue of evaluateCatalog(base)) baseKeys.add(issue.key)
  }
  const issues: CheckIssue[] = []
  for (const { key, ...issue } of evaluateCatalog(head)) {
    if (baseKeys.has(key)) continue
    issues.push(issue)
  }
  return issues
}
