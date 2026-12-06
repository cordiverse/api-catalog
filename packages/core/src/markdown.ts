import type { CheckIssue } from './check.ts'
import type { CatalogDiff, ChangeNature, ModifiedEntry } from './diff.ts'
import type { ApiEntry, Stability } from './types.ts'

/** The marker that identifies a report comment. */
export const REPORT_MARKER = '<!-- cordis-api-catalog -->'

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

function cell(text: string) {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function code(text: string) {
  const fence = text.includes('`') ? '``' : '`'
  return `${fence}${cell(text)}${fence}`
}

function link(entry: ApiEntry, options: RenderOptions, commit?: string) {
  const label = `${entry.file}:${entry.line}`
  if (!options.repository || !commit) return code(label)
  return `[${label}](${options.repository}/blob/${commit}/${entry.file}#L${entry.line})`
}

function block(lang: string, text: string) {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)))
  return `${fence}${lang}\n${text}\n${fence}`
}

function stabilityTag(stability: Stability) {
  return stability === 'stable' ? undefined : `/** @${stability} */`
}

function formatSignature(signature: string, isStatic?: boolean, stripNamespaceLine = false) {
  let lines = signature.split('\n')
  if (stripNamespaceLine) {
    const filtered = lines.filter(line => line !== 'namespace')
    if (filtered.length) lines = filtered
  }
  if (!isStatic) return lines
  return lines.map((line) => {
    if (line.startsWith('protected ')) return 'protected static ' + line.slice('protected '.length)
    return 'static ' + line
  })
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

function renderItemLines(item: RenderItem, containerStability?: Stability, stripNamespaceLine = false) {
  const { entry, base, changes, isStatic } = item
  const lines: string[] = [`// ${entry.file}:${entry.line}`]

  if (!base || !changes) {
    const tag = stabilityTag(entry.stability)
    if (tag && entry.stability !== containerStability) lines.push(tag)
    lines.push(...formatSignature(entry.signature, isStatic, stripNamespaceLine))
    return lines
  }

  const sigChanged = changes.includes('signature')
  const stabChanged = changes.includes('stability')
  const oldTag = stabilityTag(base.stability)
  const newTag = stabilityTag(entry.stability)

  if (sigChanged && !stabChanged) {
    if (newTag) lines.push(newTag)
    for (const line of formatSignature(base.signature, isStatic, stripNamespaceLine)) lines.push(`// ${line}`)
    lines.push(...formatSignature(entry.signature, isStatic, stripNamespaceLine))
  } else if (stabChanged && !sigChanged) {
    if (oldTag) lines.push(`// ${oldTag}`)
    if (newTag) lines.push(newTag)
    lines.push(...formatSignature(entry.signature, isStatic, stripNamespaceLine))
  } else {
    if (oldTag) lines.push(`// ${oldTag}`)
    for (const line of formatSignature(base.signature, isStatic, stripNamespaceLine)) lines.push(`// ${line}`)
    if (newTag) lines.push(newTag)
    lines.push(...formatSignature(entry.signature, isStatic, stripNamespaceLine))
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

function getMergeableHeader(self: RenderItem | undefined) {
  if (!self || self.changes?.includes('signature')) return
  const sigLines = self.entry.signature.split('\n').filter(line => line !== 'namespace')
  if (sigLines.length !== 1) return
  const header = sigLines[0]
  if (header.startsWith('class ') || header.startsWith('interface ')) return header
}

function renderScope(node: ScopeNode): string[][] {
  const blocks: string[][] = []
  const hasNamespaceChildren = node.children.size > 0
  const mergeableHeader = node.members.length ? getMergeableHeader(node.self) : undefined
  const selfIsBareNamespace = node.self && !node.self.changes?.includes('signature')
    && node.self.entry.signature === 'namespace' && hasNamespaceChildren
  const selfConsumed = Boolean(mergeableHeader || selfIsBareNamespace)

  if (node.self && !selfConsumed) {
    blocks.push(renderItemLines(node.self, undefined, hasNamespaceChildren))
  }

  if (node.members.length) {
    if (mergeableHeader && node.self) {
      const headerLines = renderItemLines(node.self, undefined, true)
      const last = headerLines.pop()!
      const body = joinBlocks(node.members.map(member => renderItemLines(member, node.self!.base ? undefined : node.self!.entry.stability)))
      blocks.push([...headerLines, `${last} {`, ...indent(body), '}'])
    } else {
      const keyword = isClassContainer(node) ? 'class' : 'interface'
      const body = joinBlocks(node.members.map(member => renderItemLines(member)))
      blocks.push([`${keyword} ${node.name} {`, ...indent(body), '}'])
    }
  }

  if (hasNamespaceChildren) {
    const childBlocks: string[][] = []
    for (const child of node.children.values()) {
      childBlocks.push(...renderScope(child))
    }
    const body = joinBlocks(childBlocks)
    if (selfIsBareNamespace && node.self) {
      const headerLines = renderItemLines(node.self)
      headerLines.pop()
      blocks.push([...headerLines, `namespace ${node.name} {`, ...indent(body), '}'])
    } else {
      blocks.push([`namespace ${node.name} {`, ...indent(body), '}'])
    }
  }

  return blocks
}

function renderSection(title: string, items: RenderItem[], lines: string[]) {
  if (!items.length) return
  lines.push(`### ${title}`, '')
  const byModule = new Map<string, RenderItem[]>()
  for (const item of items) {
    const mod = item.entry.module
    let list = byModule.get(mod)
    if (!list) byModule.set(mod, list = [])
    list.push(item)
  }
  for (const [mod, modItems] of byModule) {
    const tree = buildModuleTree(modItems)
    const blocks: string[][] = []
    for (const child of tree.children.values()) {
      blocks.push(...renderScope(child))
    }
    lines.push(`#### ${code(mod)}`, '', block('ts', joinBlocks(blocks).join('\n')), '')
  }
}

function toModifiedItem(item: ModifiedEntry): RenderItem {
  return { entry: item.head, base: item.base, changes: item.changes }
}

/** Render a diff and check issues as a Markdown report. */
export function render(diff: CatalogDiff, options: RenderOptions = {}) {
  const { headCommit, issues = [] } = options
  const lines: string[] = [REPORT_MARKER, '## API Changes', '']
  if (!diff.added.length && !diff.removed.length && !diff.modified.length) {
    lines.push('No API changes.', '')
  }
  renderSection('Added APIs', diff.added.map(entry => ({ entry })), lines)
  renderSection('Modified APIs', diff.modified.map(toModifiedItem), lines)
  renderSection('Removed APIs', diff.removed.map(entry => ({ entry })), lines)
  if (issues.length) {
    lines.push('### API Check Issues', '', '| API | Location | Rule | Message |', '| --- | --- | --- | --- |')
    for (const { entry, rule, message } of issues) {
      lines.push(`| ${code(entry.id)} | ${link(entry, options, headCommit)} | ${code(rule)} | ${cell(message)} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
