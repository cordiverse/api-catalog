import { posix } from 'node:path'
import type { CheckIssue } from './check.ts'
import { type CatalogDiff, type ChangeNature, type ModifiedEntry, stripNamespaceHeader } from './diff.ts'
import type { ApiEntry } from './types.ts'

/** The marker that identifies a report comment. */
export const REPORT_MARKER = '<!-- api-catalog -->'

/** Options of {@link render}. */
export interface RenderOptions {
  /** The repository URL, such as `https://github.com/cordiverse/cordis`. */
  repository?: string
  /** The commit of the base catalog, used for links to removed entries. */
  baseCommit?: string
  /** The commit of the head catalog, used for links to other entries. */
  headCommit?: string
  /** The check issues to list in the report. */
  issues?: CheckIssue[]
  /**
   * The directory of the workspace relative to the root of its repository, in POSIX form, such
   * as `packages/foo`; empty when the workspace is the repository root. It prefixes the files of
   * the locations in the report, so that they are relative to the repository root.
   */
  subdir?: string
}

interface RenderItem {
  entry: ApiEntry
  base?: ApiEntry
  changes?: ChangeNature[]
  isStatic?: boolean
}

interface ScopeNode {
  name: string
  self?: RenderItem
  members: RenderItem[]
  children: Map<string, ScopeNode>
}

/** The stability and deprecation of an entry, which determine its stability tags. */
type Status = Pick<ApiEntry, 'stability' | 'deprecated'>

interface ItemRenderOptions {
  /** The status of the container in which the entry is rendered, whose tags the entry omits. */
  container?: Status
  omitLocation?: boolean
  topLevel?: boolean
}

const CONTAINER_HEADER_RE = /^(?:abstract\s+)?(?:class|interface)\s+/
const TOP_DECL_RE = /^(?:(?:abstract\s+)?(?:class|interface)|const|let|var|function|type|enum|namespace)\s/

function cell(text: string) {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function code(text: string) {
  const fence = text.includes('`') ? '``' : '`'
  return `${fence}${cell(text)}${fence}`
}

function link(location: { file: string; line: number }, options: RenderOptions, commit?: string) {
  const label = `${location.file}:${location.line}`
  if (!options.repository || !commit) return code(label)
  return `[${label}](${options.repository}/blob/${commit}/${location.file}#L${location.line})`
}

function block(lang: string, text: string) {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)))
  return `${fence}${lang}\n${text}\n${fence}`
}

/** The stability tags of an entry, such as `/** @experimental @deprecated *\/`, omitting those of its container. */
function stabilityTag(entry: Status, container?: Status) {
  const tags: string[] = []
  if (entry.stability !== 'stable' && entry.stability !== container?.stability) tags.push(`@${entry.stability}`)
  if (entry.deprecated && !container?.deprecated) tags.push('@deprecated')
  return tags.length ? `/** ${tags.join(' ')} */` : undefined
}

function ensureContainerBraces(line: string) {
  if (CONTAINER_HEADER_RE.test(line) && !line.endsWith('{') && !line.endsWith('}')) {
    return `${line} {}`
  }
  return line
}

function prefixExport(line: string, shouldExport: boolean) {
  if (!shouldExport || !TOP_DECL_RE.test(line)) return line
  return `export ${line}`
}

/**
 * Format the lines of a signature. The bare header `namespace` marks a declaration merged with a
 * namespace, whose members are entries of their own; it is omitted when other lines remain, and
 * otherwise becomes an empty namespace of the name.
 */
function formatSignature(
  signature: string,
  name: string,
  isStatic?: boolean,
  closeHeaders = true,
  shouldExport = false,
) {
  const lines = stripNamespaceHeader(signature).split('\n')
  return lines.map((line) => {
    if (line === 'namespace') return prefixExport(`namespace ${name} {}`, shouldExport)
    if (isStatic) {
      return line.startsWith('protected ')
        ? 'protected static ' + line.slice('protected '.length)
        : 'static ' + line
    }
    const formatted = closeHeaders ? ensureContainerBraces(line) : line
    return prefixExport(formatted, shouldExport)
  })
}

/** Format the signature of an entry, each deprecated overload preceded by its tag (see {@link ApiEntry.deprecatedOverloads}). */
function formatEntrySignature(entry: ApiEntry, isStatic?: boolean, shouldExport = false) {
  const lines = formatSignature(entry.signature, entry.name, isStatic, true, shouldExport)
  if (!entry.deprecatedOverloads) return lines
  const deprecated = new Set(entry.deprecatedOverloads)
  const raw = stripNamespaceHeader(entry.signature).split('\n')
  return lines.flatMap((line, index) => deprecated.has(raw[index]) ? ['/** @deprecated */', line] : [line])
}

/** Whether the deprecated overloads of two states of an entry differ. */
function overloadsChanged(base: ApiEntry, head: ApiEntry) {
  return JSON.stringify(base.deprecatedOverloads ?? []) !== JSON.stringify(head.deprecatedOverloads ?? [])
}

function indent(lines: string[], prefix = '  ') {
  return lines.map(line => (line ? prefix + line : line))
}

function joinBlocks(blocks: string[][]) {
  const result: string[] = []
  for (const item of blocks) {
    if (!item.length) continue
    if (result.length) result.push('')
    result.push(...item)
  }
  return result
}

function renderItemLines(item: RenderItem, options: ItemRenderOptions = {}) {
  const { entry, base, changes, isStatic } = item
  const { container, omitLocation = false, topLevel = false } = options
  const lines: string[] = omitLocation ? [] : [`// ${entry.file}:${entry.line}`]
  const exportHead = topLevel && !entry.defaultOnly

  if (!base || !changes) {
    const tag = stabilityTag(entry, container)
    if (tag) lines.push(tag)
    lines.push(...formatEntrySignature(entry, isStatic, exportHead))
    return lines
  }

  const exportBase = topLevel && !base.defaultOnly
  const sigChanged = changes.includes('signature')
  const stabChanged = changes.includes('stability')
  const oldTag = stabilityTag(base)
  const newTag = stabilityTag(entry)

  if (sigChanged && !stabChanged) {
    if (newTag) lines.push(newTag)
    for (const line of formatEntrySignature(base, isStatic, exportBase)) lines.push(`// ${line}`)
    lines.push(...formatEntrySignature(entry, isStatic, exportHead))
  } else if (stabChanged && !sigChanged && !overloadsChanged(base, entry)) {
    if (oldTag) lines.push(`// ${oldTag}`)
    if (newTag) lines.push(newTag)
    lines.push(...formatEntrySignature(entry, isStatic, exportHead))
  } else {
    if (oldTag) lines.push(`// ${oldTag}`)
    for (const line of formatEntrySignature(base, isStatic, exportBase)) lines.push(`// ${line}`)
    if (newTag) lines.push(newTag)
    lines.push(...formatEntrySignature(entry, isStatic, exportHead))
  }

  return lines
}

function createScope(name: string): ScopeNode {
  return { name, members: [], children: new Map() }
}

function ensureChild(parent: ScopeNode, name: string) {
  let child = parent.children.get(name)
  if (!child) parent.children.set(name, child = createScope(name))
  return child
}

function buildModuleTree(items: RenderItem[]) {
  const root = createScope('')
  for (const item of items) {
    const { entry } = item
    if (entry.path === entry.name) {
      ensureChild(root, entry.name).self = item
      continue
    }
    const sepIndex = entry.path.length - entry.name.length - 1
    const separator = entry.path[sepIndex]
    const containerPath = entry.path.slice(0, sepIndex)
    let owner = root
    for (const segment of containerPath.split('.')) {
      owner = ensureChild(owner, segment)
    }
    if (separator === '#') {
      owner.members.push(item)
    } else if (entry.kind === 'method' || entry.kind === 'property') {
      owner.members.push({ ...item, isStatic: true })
    } else {
      ensureChild(owner, entry.name).self = item
    }
  }
  return root
}

function isClassContainer(node: ScopeNode) {
  if (node.self?.entry.kind === 'class') return true
  return node.members.some((item) => {
    if (item.isStatic || item.entry.kind === 'constructor') return true
    const sig = item.entry.signature
    return sig.startsWith('protected ') || sig.startsWith('abstract ')
  })
}

function getMergeableHeaderIndex(self: RenderItem | undefined) {
  if (!self || self.changes?.includes('signature')) return -1
  const sigLines = self.entry.signature.split('\n').filter(line => line !== 'namespace')
  const matches = sigLines.flatMap((line, index) => (CONTAINER_HEADER_RE.test(line) ? [index] : []))
  return matches.length === 1 ? matches[0] : -1
}

function renderScope(node: ScopeNode, topLevel = false): string[][] {
  const blocks: string[][] = []
  const hasNamespaceChildren = node.children.size > 0
  const mergeableIndex = node.members.length ? getMergeableHeaderIndex(node.self) : -1
  const selfIsBareNamespace = node.self && !node.self.changes?.includes('signature')
    && node.self.entry.signature === 'namespace' && hasNamespaceChildren
  const selfConsumed = mergeableIndex >= 0 || Boolean(selfIsBareNamespace)

  if (node.self && !selfConsumed) {
    blocks.push(renderItemLines(node.self, { topLevel }))
  }

  if (node.members.length) {
    if (mergeableIndex >= 0 && node.self) {
      const wholeContainer = !node.self.base
      const exportHead = topLevel && !node.self.entry.defaultOnly
      const sigLines = formatSignature(node.self.entry.signature, node.self.entry.name, false, false, exportHead)
      const prefixLines = renderItemLines(node.self, { topLevel }).slice(0, -sigLines.length)
      const body = node.members.flatMap(member => renderItemLines(member, {
        container: wholeContainer ? node.self!.entry : undefined,
        omitLocation: wholeContainer,
      }))
      const merged: string[] = [...prefixLines]
      for (let i = 0; i < sigLines.length; i++) {
        if (i === mergeableIndex) {
          merged.push(`${sigLines[i]} {`, ...indent(body), '}')
        } else {
          merged.push(ensureContainerBraces(sigLines[i]))
        }
      }
      blocks.push(merged)
    } else {
      const keyword = isClassContainer(node) ? 'class' : 'interface'
      const body = node.members.flatMap(member => renderItemLines(member))
      blocks.push([`${keyword} ${node.name} {`, ...indent(body), '}'])
    }
  }

  if (hasNamespaceChildren) {
    const childBlocks: string[][] = []
    for (const child of node.children.values()) {
      childBlocks.push(...renderScope(child, false))
    }
    const body = joinBlocks(childBlocks)
    const exportNs = topLevel && Boolean(node.self && !node.self.entry.defaultOnly)
    const nsHeader = `${exportNs ? 'export ' : ''}namespace ${node.name} {`
    if (selfIsBareNamespace && node.self) {
      const headerLines = renderItemLines(node.self, { topLevel })
      headerLines.pop()
      blocks.push([...headerLines, nsHeader, ...indent(body), '}'])
    } else {
      blocks.push([nsHeader, ...indent(body), '}'])
    }
  }

  return blocks
}

function renderTreeBlocks(items: RenderItem[], topLevel: boolean) {
  const tree = buildModuleTree(items)
  const blocks: string[][] = []
  let defaultChild: ScopeNode | undefined
  for (const child of tree.children.values()) {
    if (child.name === 'default') {
      defaultChild = child
      continue
    }
    blocks.push(...renderScope(child, topLevel))
  }
  if (defaultChild) blocks.push(...renderScope(defaultChild, topLevel))
  return blocks
}

function renderItemsBlock(items: RenderItem[]) {
  const own: RenderItem[] = []
  const augmented = new Map<string, RenderItem[]>()
  for (const item of items) {
    if (item.entry.package) {
      let list = augmented.get(item.entry.module)
      if (!list) augmented.set(item.entry.module, list = [])
      list.push(item)
    } else {
      own.push(item)
    }
  }
  const blocks: string[][] = []
  if (own.length) blocks.push(...renderTreeBlocks(own, true))
  for (const targetModule of [...augmented.keys()].sort()) {
    const body = joinBlocks(renderTreeBlocks(augmented.get(targetModule)!, false))
    blocks.push([`declare module '${targetModule}' {`, ...indent(body), '}'])
  }
  return block('ts', joinBlocks(blocks).join('\n'))
}

function toModifiedItem(item: ModifiedEntry): RenderItem {
  return { entry: item.head, base: item.base, changes: item.changes }
}

/**
 * Omit the inherited entries whose rendered change duplicates the change of a non-inherited
 * entry of the same list declared at the same location. For example, with
 * `interface Context extends Pick<Fiber, 'effect'>`, a change of `Fiber#effect` is listed once
 * rather than also as a change of `Context#effect`.
 *
 * @param states - the base and head states of an item, of which the last one determines the location.
 */
function omitInheritedDuplicates<T>(items: T[], states: (item: T) => ApiEntry[]) {
  const describe = (item: T) => {
    const list = states(item)
    const { file, line, inherited } = list[list.length - 1]
    const key = JSON.stringify([file, line, ...list.map(entry => [entry.stability, !!entry.deprecated, entry.deprecatedOverloads ?? [], entry.signature])])
    return { key, inherited }
  }
  const origins = new Set(items.map(describe).filter(item => !item.inherited).map(item => item.key))
  return items.filter((item) => {
    const { key, inherited } = describe(item)
    return !inherited || !origins.has(key)
  })
}

/**
 * Render a diff and check issues as a Markdown report. An inherited member is omitted
 * when its change is identical to the reported change of the member it is expanded from.
 */
export function render(diff: CatalogDiff, options: RenderOptions = {}) {
  const { headCommit, subdir } = options
  let issues = options.issues ?? []
  if (subdir) {
    const relocate = <T extends { file: string }>(item: T): T => ({ ...item, file: posix.join(subdir, item.file) })
    diff = {
      ...diff,
      added: diff.added.map(relocate),
      removed: diff.removed.map(relocate),
      modified: diff.modified.map(item => ({ ...item, base: relocate(item.base), head: relocate(item.head) })),
    }
    issues = issues.map(relocate)
  }
  const lines: string[] = [REPORT_MARKER, '']
  if (!diff.added.length && !diff.removed.length && !diff.modified.length) {
    lines.push('No API changes.', '')
  } else {
    const byModule = new Map<string, { private?: boolean; added: RenderItem[]; modified: RenderItem[]; removed: RenderItem[] }>()
    const ensure = (entry: ApiEntry) => {
      const mod = entry.package ?? entry.module
      let group = byModule.get(mod)
      if (!group) byModule.set(mod, group = { added: [], modified: [], removed: [] })
      if (entry.private) group.private = true
      return group
    }
    for (const entry of omitInheritedDuplicates(diff.added, entry => [entry])) {
      ensure(entry).added.push({ entry })
    }
    for (const item of omitInheritedDuplicates(diff.modified, item => [item.base, item.head])) {
      ensure(item.head).modified.push(toModifiedItem(item))
    }
    for (const entry of omitInheritedDuplicates(diff.removed, entry => [entry])) {
      ensure(entry).removed.push({ entry })
    }

    for (const mod of [...byModule.keys()].sort()) {
      const group = byModule.get(mod)!
      lines.push(`## ${code(mod)}${group.private ? ' (private)' : ''}`, '')
      if (group.added.length) lines.push('### Added', '', renderItemsBlock(group.added), '')
      if (group.modified.length) lines.push('### Modified', '', renderItemsBlock(group.modified), '')
      if (group.removed.length) lines.push('### Removed', '', renderItemsBlock(group.removed), '')
    }
  }
  if (issues.length) {
    lines.push('## API Check Issues', '', '| API | Location | Rule | Message |', '| --- | --- | --- | --- |')
    for (const issue of issues) {
      lines.push(`| ${code(issue.id)} | ${link(issue, options, headCommit)} | ${code(issue.rule)} | ${cell(issue.message)} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
