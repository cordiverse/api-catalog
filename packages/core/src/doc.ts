import { posix } from 'node:path'
import type * as ts from 'typescript'
import type { ApiDoc, ApiDocParam, ApiDocTag, ApiEntry, DocsCatalog, DocsEntry, EventDispatch } from './types.ts'
import { DOCS_SCHEMA_VERSION } from './types.ts'
import type { TypeScript } from './workspace.ts'

/** An autolink `<api:<entry id>>`, if the id can be written in one. */
function autolink(id: string) {
  return /^[^\s<>]+$/.test(id) ? `<api:${id}>` : undefined
}

const DOC_KEYS = ['summary', 'remarks', 'params', 'returns', 'see', 'deprecated', 'examples', 'dispatch', 'instance', 'rename', 'expands', 'expand', 'preventExpands', 'events', 'tags'] as const

/** Orders the fields of documentation as declared in {@link ApiDoc}; returns `undefined` without fields. */
export function orderDoc(doc: ApiDoc): ApiDoc | undefined {
  const ordered: ApiDoc = {}
  for (const key of DOC_KEYS) {
    if (doc[key] !== undefined) (ordered as any)[key] = doc[key]
  }
  return Object.keys(ordered).length ? ordered : undefined
}

/** Resolves documentation references to catalog entries. */
export interface DocLinkResolver {
  /**
   * The identifier of the non-internal entry declared by a symbol, if any. A member of a
   * non-internal enum is identified as `<enum id>.<member>`, such as `cordis:FiberState.ACTIVE`.
   */
  resolveSymbol(symbol: ts.Symbol): string | undefined
  /** Whether a non-internal entry or enum member (see {@link resolveSymbol}) with the identifier exists. */
  hasEntry(id: string): boolean
  /**
   * The identifier of the non-internal member keyed by the unique symbol that the entry `key`
   * holds, on the instances named `instance` by `@instance`, such as `cordis:Context#[symbols.services]`
   * for the instance `ctx` and the key `cordis:Context.services`.
   */
  resolveKeyedMember?(instance: string, key: string): string | undefined
}

type LinkNode = ts.JSDocLink | ts.JSDocLinkCode | ts.JSDocLinkPlain

/** The tags that the extractor handles, which the documentation omits from its other tags. */
const EXTRACTED_TAGS = new Set(['expand', 'expandType', 'preventExpand', 'instance', 'rename'])

const DISPATCH_METHODS = new Set<string>(['emit', 'emitAsync', 'bail', 'bailAsync', 'cascade'])
const MODIFIER_TAGS = new Set(['experimental', 'internal', 'hidden'])
const LINK_RE = /^\{@(link|linkcode|linkplain)\s+([^\s|}]+)\s*(?:\|\s*)?([\s\S]*?)\s*\}$/
const URL_RE = /^[a-z][a-z\d+.-]*:\/\/\S+/i
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const PATH_RE = /^[\w$]+(?:[.#][\w$]+)*$/
const KEYED_RE = /^([\w$]+)\[([\w$]+(?:\.[\w$]+)*)\]$/

/** Returns `name` as a property name of an entry path, quoted with JSON when it is not an identifier. */
export function formatPropertyName(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
}

function code(text: string) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length))
  const fence = '`'.repeat(longest + 1)
  return longest ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`
}

/** Remove the comment margin (leading whitespace, `*` and one space) from every line but the first. */
function stripMargin(text: string) {
  return text.split(/\r?\n/).map((line, index) => index ? line.replace(/^[ \t]*\*(?!\/)[ \t]?/, '') : line).join('\n')
}

/** Trim trailing whitespace of each line and remove leading and trailing blank lines. */
function trimLines(text: string) {
  const lines = text.split('\n').map(line => line.trimEnd())
  lines[0] = lines[0].trimStart()
  while (lines.length && !lines[0]) lines.shift()
  while (lines.length && !lines.at(-1)) lines.pop()
  return lines.join('\n')
}

/** Extracts the documentation of entries from JSDoc comments. */
export class DocExtractor {
  constructor(private ts: TypeScript, private checker: ts.TypeChecker, private resolver: DocLinkResolver) {}

  /**
   * Extract the documentation of an entry from its declarations, ordered by preference.
   * `module` is the module of the entry, used to resolve references by path.
   */
  extract(decls: readonly ts.Node[], module: string): ApiDoc | undefined {
    const block = this.findBlock(decls, new Set())
    if (!block) return
    return this.parse(block, module)
  }

  /**
   * Extract the documentation of an overload from its own declarations,
   * without falling back to other overloads or overridden members.
   */
  extractOwn(decls: readonly ts.Node[], module: string): ApiDoc | undefined {
    for (const decl of decls) {
      const block = this.getBlock(decl)
      if (block && this.hasContent(block)) return this.parse(block, module)
    }
  }

  private getJsDocTarget(decl: ts.Node): ts.Node {
    const { ts } = this
    if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) && ts.isVariableStatement(decl.parent.parent)) {
      return decl.parent.parent
    }
    return decl
  }

  /** The JSDoc block immediately preceding a declaration, if any. */
  private getBlock(decl: ts.Node): ts.JSDoc | undefined {
    const target = this.getJsDocTarget(decl)
    return this.ts.getJSDocCommentsAndTags(target).filter((node): node is ts.JSDoc => this.ts.isJSDoc(node)).at(-1)
  }

  private hasContent(block: ts.JSDoc) {
    const { comment } = block
    if (typeof comment === 'string' ? comment.trim() : comment?.some(part => part.kind !== this.ts.SyntaxKind.JSDocText || part.text.trim())) return true
    return !!block.tags?.some(tag => !MODIFIER_TAGS.has(tag.tagName.text))
  }

  private findBlock(decls: readonly ts.Node[], seen: Set<ts.Node>): ts.JSDoc | undefined {
    for (const decl of decls) {
      const block = this.getBlock(decl)
      if (block && this.hasContent(block)) return block
    }
    for (const decl of decls) {
      if (seen.has(decl)) continue
      seen.add(decl)
      const block = this.findBaseBlock(decl, seen)
      if (block) return block
    }
  }

  /** The documentation of the base member overridden by a class member without documentation. */
  private findBaseBlock(decl: ts.Node, seen: Set<ts.Node>): ts.JSDoc | undefined {
    const { ts } = this
    let classDecl: ts.Node
    let name: ts.Node | undefined
    let isStatic = false
    if (ts.isParameter(decl) && ts.isConstructorDeclaration(decl.parent)) {
      classDecl = decl.parent.parent
      name = decl.name
    } else if (ts.isClassElement(decl) && !ts.isConstructorDeclaration(decl)) {
      classDecl = decl.parent
      name = decl.name
      isStatic = !!(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Static)
    } else {
      return
    }
    if (!name || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))) return
    if (!ts.isClassLike(classDecl)) return
    for (const clause of classDecl.heritageClauses ?? []) {
      if (isStatic && clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
      for (const expr of clause.types) {
        const type = isStatic ? this.checker.getTypeAtLocation(expr.expression) : this.checker.getTypeAtLocation(expr)
        const prop = type.getProperty(name.text)
        if (!prop?.declarations?.length) continue
        const block = this.findBlock(prop.declarations, seen)
        if (block) return block
      }
    }
  }

  private collectLinks(block: ts.JSDoc): LinkNode[] {
    const links: LinkNode[] = []
    const visit = (comment: string | ts.NodeArray<ts.JSDocComment> | undefined) => {
      if (!comment || typeof comment === 'string') return
      for (const part of comment) {
        if (part.kind !== this.ts.SyntaxKind.JSDocText) links.push(part as LinkNode)
      }
    }
    visit(block.comment)
    for (const tag of block.tags ?? []) visit(tag.comment)
    return links.sort((a, b) => a.pos - b.pos)
  }

  private parse(block: ts.JSDoc, module: string): ApiDoc | undefined {
    const { ts } = this
    const sourceFile = block.getSourceFile()
    const source = sourceFile.text
    const links = this.collectLinks(block)
    const tags = block.tags ?? []
    const end = source.endsWith('*/', block.end) ? block.end - 2 : block.end
    const tagEnd = (index: number) => tags[index + 1]?.pos ?? end
    const render = (start: number, stop: number) => this.render(source, start, stop, links, module)

    const doc: ApiDoc = {}
    const summary = render(block.pos + 3, tags[0]?.pos ?? end)
    if (summary) doc.summary = summary
    const params: ApiDocParam[] = []
    const see: string[] = []
    const examples: string[] = []
    const others: ApiDocTag[] = []
    tags.forEach((tag, index) => {
      const name = tag.tagName.text
      const stop = tagEnd(index)
      if (ts.isJSDocParameterTag(tag)) {
        let start = Math.max(tag.name.end, tag.typeExpression?.end ?? 0)
        if (tag.isBracketed) {
          const bracket = source.indexOf(']', start)
          if (bracket >= 0 && bracket < stop) start = bracket + 1
        }
        params.push({ name: tag.name.getText(sourceFile), text: render(start, stop).replace(/^-\s+/, '') })
      } else if (ts.isJSDocReturnTag(tag)) {
        if (doc.returns === undefined) doc.returns = render(tag.typeExpression?.end ?? tag.tagName.end, stop).replace(/^-\s+/, '')
      } else if (ts.isJSDocSeeTag(tag)) {
        const text = this.renderSee(tag, source, stop, render, module)
        if (text) see.push(text)
      } else if (name === 'deprecated') {
        const text = render(tag.tagName.end, stop)
        if (text && doc.deprecated === undefined) doc.deprecated = text
      } else if (name === 'remarks') {
        const text = render(tag.tagName.end, stop)
        if (text) doc.remarks = doc.remarks ? `${doc.remarks}\n\n${text}` : text
      } else if (name === 'example') {
        const text = trimLines(stripMargin(source.slice(tag.tagName.end, stop)))
        if (text) examples.push(text)
      } else if (EXTRACTED_TAGS.has(name)) {
        // The extractor resolves the expansion tags, whose code is taken from the declarations,
        // and validates `@instance` and `@rename` tags.
      } else if (!MODIFIER_TAGS.has(name)) {
        const text = render(tag.tagName.end, stop)
        if (name === 'dispatch' && doc.dispatch === undefined && DISPATCH_METHODS.has(text)) doc.dispatch = text as EventDispatch
        else others.push({ name, text })
      }
    })
    if (params.length) doc.params = params
    if (see.length) doc.see = see
    if (examples.length) doc.examples = examples
    if (others.length) doc.tags = others
    return orderDoc(doc)
  }

  private renderSee(
    tag: ts.JSDocSeeTag,
    source: string,
    stop: number,
    render: (start: number, stop: number) => string,
    module: string,
  ) {
    let start = tag.tagName.end
    while (start < stop && /\s/.test(source[start])) start++
    const url = URL_RE.exec(source.slice(start, stop))
    if (url) {
      const rest = render(start + url[0].length, stop)
      return `<${url[0]}>` + (rest ? ' ' + rest : '')
    }
    const reference = tag.name?.name
    if (!reference) return render(tag.tagName.end, stop)
    let written = reference.getText()
    let restStart = tag.name!.end
    if (source.startsWith('()', restStart)) {
      written += '()'
      restStart += 2
    }
    const id = this.resolveReference(reference, written, module)
    const rest = render(restStart, stop)
    return (id ? autolink(id) ?? `[${code(written)}](api:${id})` : code(written)) + (rest ? ' ' + rest : '')
  }

  /**
   * Render the comment text in `[start, stop)` as Markdown, rewriting inline links
   * outside code spans and fenced code blocks.
   */
  private render(source: string, start: number, stop: number, links: LinkNode[], module: string) {
    const included = links.filter(link => link.pos >= start && link.end <= stop)
    let text = ''
    let cursor = start
    included.forEach((link, index) => {
      text += source.slice(cursor, link.pos) + `\0${index}\0`
      cursor = link.end
    })
    text = trimLines(stripMargin(text + source.slice(cursor, stop)))
    if (!included.length) return text
    let fence: string | undefined
    return text.split('\n').map((line) => {
      const marker = FENCE_RE.exec(line)?.[1]
      if (marker && !fence) fence = marker
      else if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined
      return line.replace(/\0(\d+)\0/g, (_, index: string, offset: number) => {
        const link = included[+index]
        const raw = stripMargin(source.slice(link.pos, link.end)).replace(/\s*\n\s*/g, ' ')
        const inCode = fence || (line.slice(0, offset).match(/`/g)?.length ?? 0) % 2 === 1
        return inCode ? raw : this.renderLink(link, raw, module)
      })
    }).join('\n')
  }

  private renderLink(link: LinkNode, raw: string, module: string) {
    const match = LINK_RE.exec(raw)
    if (!match) return raw
    const [, kind, target, label] = match
    if (URL_RE.test(target)) return label ? `[${label}](${target})` : `<${target}>`
    const text = label || target
    const display = kind === 'linkplain' || (kind === 'link' && label) ? text : code(text)
    // A keyed member is written as accessed, such as `ctx[Context.services]`, and keeps this text.
    const keyed = target.match(KEYED_RE)
    if (keyed) {
      const key = this.resolvePath(keyed[2], module)
      const id = key && this.resolver.resolveKeyedMember?.(keyed[1], key)
      return id ? `[${display}](api:${id})` : display
    }
    const id = link.name ? this.resolveReference(link.name, target, module) : this.resolvePath(target, module)
    if (!id) return display
    // The label of a link without one is left to the documentation, which names the entry.
    return (!label && kind !== 'linkplain' && autolink(id)) || `[${display}](api:${id})`
  }

  private symbolOf(name: ts.EntityName | ts.JSDocMemberName) {
    return this.checker.getSymbolAtLocation(this.ts.isJSDocMemberName(name) ? name.right : name)
  }

  /**
   * Resolve a reference to a non-internal entry:
   *
   * 1. for `A.b` or `A#b`, the member entry of the entry of `A`, preferring the written separator;
   * 2. the entry declared by the symbol that the checker resolves;
   * 3. the entry whose path within `module` is the reference as written, with either separator for the last segment.
   */
  private resolveReference(name: ts.EntityName | ts.JSDocMemberName, written: string, module: string) {
    const { ts } = this
    if (ts.isQualifiedName(name) || ts.isJSDocMemberName(name)) {
      const left = this.symbolOf(name.left)
      const leftId = left && this.resolver.resolveSymbol(left)
      if (leftId) {
        const member = formatPropertyName(name.right.text)
        const separators = ts.isJSDocMemberName(name) ? ['#', '.'] : ['.', '#']
        for (const separator of separators) {
          const id = leftId + separator + member
          if (this.resolver.hasEntry(id)) return id
        }
      }
    }
    const symbol = this.symbolOf(name)
    const id = symbol && this.resolver.resolveSymbol(symbol)
    return id ?? this.resolvePath(written, module)
  }

  private resolvePath(written: string, module: string) {
    const path = written.replace(/\(\)$/, '')
    if (!PATH_RE.test(path)) return
    const candidates = [path]
    const index = Math.max(path.lastIndexOf('.'), path.lastIndexOf('#'))
    if (index > 0) candidates.push(path.slice(0, index) + (path[index] === '.' ? '#' : '.') + path.slice(index + 1))
    for (const candidate of candidates) {
      const id = `${module}:${candidate}`
      if (this.resolver.hasEntry(id)) return id
    }
  }
}

const DOCS_ENTRY_KEYS = [
  'id', 'module', 'package', 'path', 'name', 'kind', 'file', 'line', 'endLine',
  'stability', 'tag', 'deprecated', 'hidden', 'event', 'augmented', 'origin', 'signature', 'code', 'references', 'typeDefaults', 'overloads', 'hiddenParams', 'members', 'inherited', 'defaultOnly', 'doc',
] as const satisfies readonly (keyof DocsEntry)[]

/** Options of {@link createDocsCatalog}. */
export interface DocsCatalogOptions {
  /**
   * The directory of the workspace relative to the root of its repository, in POSIX form, such
   * as `packages/foo`; empty when the workspace is the repository root. It prefixes the file of
   * every entry, so that the file is relative to the repository root.
   */
  subdir?: string
}

/** Create the documentation catalog from the non-internal entries of a catalog. */
export function createDocsCatalog(entries: readonly ApiEntry[], sourceCommit: string, options: DocsCatalogOptions = {}): DocsCatalog {
  const result: Record<string, DocsEntry> = {}
  for (const entry of [...entries].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (entry.stability === 'internal') continue
    const item: Record<string, unknown> = {}
    for (const key of DOCS_ENTRY_KEYS) {
      if (entry[key] !== undefined) item[key] = entry[key]
    }
    if (options.subdir) item.file = posix.join(options.subdir, entry.file)
    result[entry.id] = item as DocsEntry
  }
  return { schema_version: DOCS_SCHEMA_VERSION, source_commit: sourceCommit, entries: result }
}
