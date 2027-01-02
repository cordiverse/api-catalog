import { relative, resolve, sep } from 'node:path'
import type * as ts from 'typescript'
import { type ApiDocExpand, type ApiEntry, type ApiEnumMember, type ApiKind, type ApiOverload, type Catalog, type DeprecatedUsage, type Directive, type ExpandMode, type InternalAccess, type InvalidExpandTag, type InvalidInstanceTag, type InvalidParamTag, type InvalidRenameTag, type JsDocMeta, type RedundantStabilityTag, SCHEMA_VERSION, type Stability, type StabilityTag } from './types.ts'
import { DocExtractor, formatPropertyName, orderDoc } from './doc.ts'
import { getWorkspacePackages, loadTypeScript, type TypeScript, type WorkspacePackage } from './workspace.ts'

/** Options of {@link extract}. */
export interface ExtractOptions {
  /** The path of the workspace root. */
  root: string
  /** The TypeScript module. Defaults to the one installed in the workspace. */
  typescript?: TypeScript
  /** Whether to extract the documentation of entries ({@link ApiEntry.doc} and {@link ApiEntry.overloads}). */
  docs?: boolean
}

/** A public overload of an entry: its signature and the declarations that produce it. */
interface Overload {
  signature: string
  decls: ts.Node[]
}

/** The declarations from which the documentation of an entry is extracted. */
interface DocSource {
  /** The declarations of the entry, ordered by preference. */
  decls: readonly ts.Node[]
  /** The public overloads, when there are more than one. */
  overloads?: Overload[]
}

type Declaration = ts.Declaration & { body?: ts.Node }

interface DeclEntryInfo {
  entry: ApiEntry
  allDeprecated: boolean
  partialDeprecated: boolean
}

/** Stability tags in the order of precedence; `@deprecated` is independent of them. */
const STABILITY_TAGS = ['internal', 'experimental'] as const
const STABILITY_TAG_SET = new Set<string>([...STABILITY_TAGS, 'deprecated'])

/** The stability and deprecation that a container passes to its members. */
interface Inherited {
  stability?: Exclude<Stability, 'stable'>
  deprecated?: boolean
}
const UNDERSCORE_KINDS = new Set<ApiKind>(['class', 'function', 'method', 'property'])
const BUILTIN_TYPE_PACKAGES = new Set(['typescript', '@types/node', 'undici-types'])
const MODIFIER_TAGS = new Set(['experimental', 'internal', 'hidden'])
/** The modes of the expansion tags (see {@link ExpandMode}). */
const EXPAND_MODES = new Set<string>(['code', 'list', 'section'] satisfies ExpandMode[])
const PROTOCOL_SYMBOL_RE = /^\[(Symbol\.|(?:Service|symbols)\.(?:init|invoke|metadata)\]$)/
const MUTATING_ARRAY_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])
const DIRECTIVE_PREFIX_RE = /^\/\/\s*api-catalog:(.*)$/
const DIRECTIVE_BODY_RE = /^(allow|expect)\(([^)]*)\)(?:\s+--(?:\s+.*)?)?$/

class Extractor {
  private checker: ts.TypeChecker
  private printer: ts.Printer
  private entries = new Map<string, ApiEntry>()
  private entryMeta = new Map<string, { decls: Declaration[]; pkg: WorkspacePackage }>()
  private declToEntry = new Map<ts.Declaration, DeclEntryInfo>()
  private exportedDecls = new Map<WorkspacePackage, Set<ts.Declaration>>()
  private fileExportedDecls = new Map<ts.SourceFile, Set<ts.Declaration>>()
  private recursiveTypeAliases = new Map<ts.Symbol, boolean>()
  /** The type parameters whose defaults are being normalized (see {@link defaultArgument}). */
  private activeDefaults = new Set<ts.Type>()
  private visited = new Set<ts.Declaration>()
  private docSources = new Map<string, DocSource>()
  /**
   * The event maps of the containers that extend a type of the cordis `EventEmitter` of them,
   * such as `Pick<EventEmitter<Fiber.Events>, 'on'>` for `Fiber` (see {@link eventMapsIn}).
   */
  private eventHosts = new Map<string, ts.Symbol[]>()
  /** Whether a symbol is the class `EventEmitter` of the package `cordis`, by symbol. */
  private emitterCache = new Map<ts.Symbol, boolean>()
  /** The symbols of the members that inherited entries are expanded from. */
  private origins = new Map<string, ts.Symbol>()
  /** The non-internal members of enum entries, whose documentation is extracted with the entries. */
  private enumMembers = new Map<string, { decl: ts.EnumMember; member: Omit<ApiEnumMember, 'doc'> }[]>()
  /** The ids of the non-internal enum members, such as `cordis:FiberState.ACTIVE`, which links may reference. */
  private enumMemberIds = new Map<ts.Node, string>()
  private formatFlags: ts.TypeFormatFlags
  /** The node builder flags that correspond to {@link formatFlags}. */
  private nodeBuilderFlags: ts.NodeBuilderFlags
  private packagesByDepth: WorkspacePackage[] = []

  constructor(private ts: TypeScript, private root: string, private program: ts.Program, private docs = false) {
    this.checker = program.getTypeChecker()
    this.printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })
    this.formatFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
    this.nodeBuilderFlags = ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope
  }

  private findPackageForFile(fileName: string): WorkspacePackage | undefined {
    for (const pkg of this.packagesByDepth) {
      if (this.isInPackageFile(fileName, pkg)) return pkg
    }
  }

  run(packages: WorkspacePackage[]): ApiEntry[] {
    this.packagesByDepth = [...packages].sort((a, b) => b.dir.length - a.dir.length)
    // Candidates are keyed by declaration, since aliases of the same declaration,
    // such as `export { Server }` and `export default Server`, may resolve to
    // distinct symbols, of which only one includes the module augmentations.
    type Candidate = { module: string; name: string; pkg: WorkspacePackage; internal?: boolean }
    type DefaultAlias = { module: string; targetName: string; decl: ts.Declaration; symbol: ts.Symbol; internal?: boolean }
    const candidates = new Map<ts.Declaration, { symbol: ts.Symbol; list: Candidate[] }>()
    const defaultAliases: DefaultAlias[] = []
    for (const pkg of packages) {
      const pkgExports = new Set<ts.Declaration>()
      this.exportedDecls.set(pkg, pkgExports)
      for (const entry of pkg.entries) {
        const sourceFile = this.program.getSourceFile(entry.file)
        const moduleSymbol = sourceFile && this.checker.getSymbolAtLocation(sourceFile)
        if (!moduleSymbol || !sourceFile) continue
        const internalExportNames = this.getInternalExportNames(sourceFile)
        for (const exported of this.checker.getExportsOfModule(moduleSymbol)) {
          const symbol = this.resolveAlias(exported)
          if (!this.isLocal(symbol)) continue
          const internal = internalExportNames.has(exported.name)
          const declInternal = this.getStabilityTag((symbol.declarations ?? []) as Declaration[]) === 'internal'
          if (!internal && !declInternal) this.recordExportedSymbol(pkgExports, symbol)
          const key = symbol.declarations![0]
          let candidate = candidates.get(key)
          if (!candidate) candidates.set(key, candidate = { symbol, list: [] })
          // The symbol with more declarations includes the module augmentations.
          if (symbol.declarations!.length > candidate.symbol.declarations!.length) candidate.symbol = symbol
          candidate.list.push({ module: entry.module, name: exported.name, pkg, ...(internal ? { internal: true } : {}) })

          if (exported.name === 'default' && exported !== symbol && symbol.name !== 'default') {
            defaultAliases.push({
              module: entry.module,
              targetName: symbol.name,
              decl: exported.declarations?.[0] ?? symbol.declarations![0],
              symbol,
              ...(internal ? { internal: true } : {}),
            })
          }
        }
      }
    }
    for (const { symbol, list } of candidates.values()) {
      // A symbol exported by several entries is cataloged once, preferably under
      // a non-internal named export of the package that declares it.
      const file = symbol.declarations![0].getSourceFile().fileName
      const score = (item: Candidate) => {
        const owned = !relative(item.pkg.dir, file).startsWith('..')
        return (item.internal ? 4 : 0) + (owned ? 0 : 2) + (item.name === 'default' ? 1 : 0)
      }
      const best = list.reduce((a, b) => score(b) < score(a) ? b : a)
      const isDefaultOnly = best.name === 'default'
      const isExportAssignment = symbol.declarations?.some(d => this.ts.isExportAssignment(d))
      const entryName = isDefaultOnly && symbol.name !== 'default' && !isExportAssignment ? symbol.name : best.name
      this.visitSymbol(symbol, best.module, entryName, entryName, best.pkg, best.internal ? { stability: 'internal' } : {}, isDefaultOnly)
    }

    for (const { module, targetName, decl, symbol, internal } of defaultAliases) {
      const status = this.getStatus((symbol.declarations ?? []) as Declaration[], internal ? { stability: 'internal' } : {})
      if (internal) Object.assign(status, { stability: 'internal', tag: 'internal' })
      this.add({
        module,
        path: 'default',
        name: 'default',
        kind: 'variable',
        ...status,
        signature: `export default ${targetName}`,
        defaultOnly: true,
      }, decl)
    }

    for (const [id, { decls, pkg }] of this.entryMeta) {
      const entry = this.entries.get(id)
      if (!entry || entry.stability === 'internal' || entry.inherited) continue
      const { forgottenExports, undeclaredTypeDependencies } = this.analyzeSignatureReferences(decls, pkg)
      if (forgottenExports.length) entry.forgottenExports = forgottenExports
      if (undeclaredTypeDependencies.length) entry.undeclaredTypeDependencies = undeclaredTypeDependencies
    }

    this.markEvents()

    // The expansion tags are resolved after all entries are known.
    const { expanded, typeExpands, prevented } = this.resolveExpansions()

    // Documentation is extracted after all entries are known, so that references resolve to any entry.
    if (!this.docs) return [...this.entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const memberIds = new Set(this.enumMemberIds.values())
    const docs = new DocExtractor(this.ts, this.checker, {
      resolveSymbol: symbol => this.resolveEntryId(symbol),
      hasEntry: id => (this.entries.has(id) && this.entries.get(id)!.stability !== 'internal') || memberIds.has(id),
      resolveKeyedMember: (instance, key) => this.resolveKeyedMember(instance, key),
    })
    for (const [id, symbol] of this.origins) {
      const origin = this.resolveEntryId(symbol)
      if (origin && origin !== id) this.entries.get(id)!.origin = origin
    }
    for (const [id, source] of this.docSources) {
      const entry = this.entries.get(id)!
      let doc = docs.extract(source.decls, entry.module)
      // The deprecation of some overloads is documented on those overloads, not on the entry.
      if (doc?.deprecated !== undefined && entry.deprecatedOverloads) {
        doc = orderDoc({ ...doc, deprecated: undefined })
      }
      if (doc) entry.doc = doc
      if (entry.jsdoc?.instance) entry.doc = orderDoc({ ...entry.doc, instance: entry.jsdoc.instance })
      if (entry.jsdoc?.rename) entry.doc = orderDoc({ ...entry.doc, rename: entry.jsdoc.rename })
      const hidden = (decls: readonly ts.Node[]) => decls.some(decl => this.hasTag(decl, 'hidden'))
      if (source.overloads ? source.overloads.every(overload => hidden(overload.decls)) : hidden(source.decls)) entry.hidden = true
      const references = this.resolveReferences(entry, source.decls[0])
      if (Object.keys(references).length) entry.references = references
      const members = this.enumMembers.get(id)
      if (members) {
        entry.members = members.map(({ decl, member }) => {
          const doc = docs.extractOwn([decl], entry.module)
          return { ...member, ...(doc ? { doc } : {}) }
        })
      }
      if (!source.overloads) {
        const hiddenParams = this.trailingHiddenParams(source.decls)
        if (hiddenParams) entry.hiddenParams = hiddenParams
        continue
      }
      entry.overloads = source.overloads.map(({ signature, decls }): ApiOverload => {
        let doc = docs.extractOwn(decls, entry.module)
        const expands = doc && this.overloadExpands(entry, decls)
        if (expands?.length) doc = orderDoc({ ...doc, expands })
        const tagged = !entry.hidden && hidden(decls)
        const relative = this.relativize(signature)
        const deprecated = !!entry.deprecatedOverloads?.includes(relative)
        const hiddenParams = this.trailingHiddenParams(decls)
        return {
          signature: relative,
          ...(doc ? { doc } : {}),
          ...(deprecated ? { deprecated } : {}),
          ...(tagged ? { hidden: tagged } : {}),
          ...(hiddenParams ? { hiddenParams } : {}),
        }
      })
    }
    for (const [id, items] of expanded) {
      const entry = this.entries.get(id)!
      const expands = items.map(({ id, mode }): ApiDocExpand => ({ id, mode, code: this.declarationCode(id) }))
      entry.doc = orderDoc({ ...entry.doc, expands })
    }
    for (const entry of this.entries.values()) {
      if (entry.kind !== 'type' || entry.stability === 'internal') continue
      const code = this.declarationCode(entry.id)
      if (code) entry.code = code
    }
    for (const [id, mode] of typeExpands) {
      const entry = this.entries.get(id)!
      entry.doc = orderDoc({ ...entry.doc, expand: { id, mode, code: this.declarationCode(id) } })
    }
    for (const [id, ids] of prevented) {
      const entry = this.entries.get(id)!
      entry.doc = orderDoc({ ...entry.doc, preventExpands: ids })
    }
    // A container lists the events of the event maps of the `EventEmitter` types that it extends.
    for (const [id, maps] of this.eventHosts) {
      const entry = this.entries.get(id)
      if (!entry || entry.stability === 'internal') continue
      const events = [...new Set(maps.map(map => this.resolveEntryId(map)).filter((id): id is string => !!id))]
      if (events.length) entry.doc = orderDoc({ ...entry.doc, events })
    }
    // An inherited member shows the documentation of its origin, including the types that it
    // expands and the expansions that it prevents.
    for (const entry of this.entries.values()) {
      const origin = entry.origin ? this.entries.get(entry.origin)?.doc : undefined
      if (origin?.expands) entry.doc = orderDoc({ ...entry.doc, expands: origin.expands })
      if (origin?.preventExpands) entry.doc = orderDoc({ ...entry.doc, preventExpands: origin.preventExpands })
    }

    return [...this.entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  }

  /** The identifier of the non-internal entry or enum member declared by a symbol, if any. */
  private resolveEntryId(symbol: ts.Symbol): string | undefined {
    for (const decl of this.resolveAlias(symbol).declarations ?? []) {
      const info = this.declToEntry.get(decl)
      if (info) return info.entry.stability === 'internal' ? undefined : info.entry.id
      const member = this.enumMemberIds.get(decl)
      if (member) return member
    }
  }

  private getInternalExportNames(sourceFile: ts.SourceFile, visited = new Set<ts.SourceFile>()): Set<string> {
    if (visited.has(sourceFile)) return new Set()
    visited.add(sourceFile)
    const { ts } = this
    const internalNames = new Set<string>()
    const publicNames = new Set<string>()
    const addTargetNames = (stmt: ts.ExportDeclaration, target: Set<string>) => {
      if (stmt.exportClause) {
        if (ts.isNamedExports(stmt.exportClause)) {
          for (const spec of stmt.exportClause.elements) target.add(spec.name.text)
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          target.add(stmt.exportClause.name.text)
        }
      } else if (stmt.moduleSpecifier) {
        const targetMod = this.checker.getSymbolAtLocation(stmt.moduleSpecifier)
        if (!targetMod) return
        for (const exp of this.checker.getExportsOfModule(targetMod)) {
          if (exp.name !== 'default') target.add(exp.name)
        }
      }
    }
    for (const stmt of sourceFile.statements) {
      if (ts.isExportDeclaration(stmt)) {
        const isInternal = ts.getJSDocTags(stmt).some(tag => tag.tagName.text === 'internal')
        if (isInternal) {
          addTargetNames(stmt, internalNames)
        } else if (!stmt.exportClause && stmt.moduleSpecifier) {
          // Propagate statement-level `@internal` from transitive `export *` files.
          const targetMod = this.checker.getSymbolAtLocation(stmt.moduleSpecifier)
          const targetFile = targetMod?.valueDeclaration && ts.isSourceFile(targetMod.valueDeclaration)
            ? targetMod.valueDeclaration
            : undefined
          const nestedInternal = targetFile ? this.getInternalExportNames(targetFile, visited) : new Set<string>()
          if (targetMod) {
            for (const exp of this.checker.getExportsOfModule(targetMod)) {
              if (exp.name === 'default') continue
              if (nestedInternal.has(exp.name)) internalNames.add(exp.name)
              else publicNames.add(exp.name)
            }
          }
        } else {
          addTargetNames(stmt, publicNames)
        }
      } else if (ts.isExportAssignment(stmt)) {
        publicNames.add('default')
      } else if (this.hasModifier(stmt, ts.ModifierFlags.Export)) {
        if (this.hasModifier(stmt, ts.ModifierFlags.Default)) {
          publicNames.add('default')
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) publicNames.add(decl.name.text)
          }
        } else if ('name' in stmt && stmt.name && ts.isIdentifier(stmt.name as ts.Node)) {
          publicNames.add((stmt.name as ts.Identifier).text)
        }
      }
    }
    for (const name of publicNames) internalNames.delete(name)
    return internalNames
  }

  private recordExportedSymbol(set: Set<ts.Declaration>, symbol: ts.Symbol, seen = new Set<ts.Symbol>()) {
    if (seen.has(symbol)) return
    seen.add(symbol)
    for (const decl of symbol.declarations ?? []) set.add(decl)
    if (symbol.flags & (this.ts.SymbolFlags.ValueModule | this.ts.SymbolFlags.NamespaceModule)) {
      for (const exported of this.checker.getExportsOfModule(symbol)) {
        const target = this.resolveAlias(exported)
        if (this.isLocal(target) && this.getStabilityTag((target.declarations ?? []) as Declaration[]) !== 'internal') {
          this.recordExportedSymbol(set, target, seen)
        }
      }
    }
  }

  private resolveAlias(symbol: ts.Symbol) {
    return symbol.flags & this.ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol
  }

  private isLocal(symbol: ts.Symbol) {
    const decl = symbol.declarations?.[0]
    if (!decl) return false
    const path = relative(this.root, decl.getSourceFile().fileName)
    return !path.startsWith('..') && !path.split(sep).includes('node_modules')
  }

  private isInPackage(decl: ts.Declaration, pkg: WorkspacePackage) {
    const path = relative(pkg.dir, decl.getSourceFile().fileName)
    return !path.startsWith('..') && !path.split(sep).includes('node_modules')
  }

  private normalize(text: string) {
    return text.replace(/\s+/g, ' ').replace(/ ?\{ \}$/, '').trim()
  }

  private print(node: ts.Node, sourceFile = node.getSourceFile()) {
    return this.normalize(this.printer.printNode(this.ts.EmitHint.Unspecified, node, sourceFile))
  }

  private location(decl: ts.Node) {
    const sourceFile = decl.getSourceFile()
    const { line } = sourceFile.getLineAndCharacterOfPosition(decl.getStart(sourceFile))
    return { file: relative(this.root, sourceFile.fileName).split(sep).join('/'), line: line + 1 }
  }

  /**
   * The 1-based last line of a declaration. A function-like declaration extends over the
   * declarations of the same kind and name that directly follow it, which are its other
   * overloads and its implementation.
   */
  private endLine(decl: ts.Node) {
    const { ts } = this
    const sourceFile = decl.getSourceFile()
    let last = decl
    const parent = decl.parent as ts.Node | undefined
    const siblings: readonly ts.Node[] | undefined = !parent ? undefined
      : ts.isSourceFile(parent) || ts.isModuleBlock(parent) ? parent.statements
        : ts.isClassLike(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeLiteralNode(parent) ? parent.members
          : undefined
    if (siblings && ts.isFunctionLike(decl)) {
      const key = (node: ts.Node) => `${node.kind}\0${(node as ts.NamedDeclaration).name?.getText(sourceFile) ?? ''}`
      const name = key(decl)
      for (let i = siblings.indexOf(decl) + 1; i < siblings.length && key(siblings[i]) === name; i++) {
        last = siblings[i]
      }
    }
    return sourceFile.getLineAndCharacterOfPosition(last.getEnd()).line + 1
  }

  private commentText(comment: string | ts.NodeArray<ts.JSDocComment> | undefined): string {
    if (!comment) return ''
    if (typeof comment === 'string') return comment.trim()
    return comment.map((part) => {
      if (part.kind === this.ts.SyntaxKind.JSDocText) return part.text
      return part.getText()
    }).join('').trim()
  }

  private getJsDocTarget(decl: ts.Node): ts.Node {
    const { ts } = this
    if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) && ts.isVariableStatement(decl.parent.parent)) {
      return decl.parent.parent
    }
    return decl
  }

  private getJsDocBlocks(decl: ts.Node): ts.JSDoc[] {
    const target = this.getJsDocTarget(decl)
    const nodes = this.ts.getJSDocCommentsAndTags(target)
    return nodes.filter((node): node is ts.JSDoc => this.ts.isJSDoc(node))
  }

  private getOwnJsDocTags(decl: ts.Node): readonly ts.JSDocTag[] {
    return this.getJsDocBlocks(decl).flatMap(doc => doc.tags ?? [])
  }

  /**
   * The parameters of a signature declaration tagged `@hidden` in their own JSDoc, in order,
   * except `this` and constructor parameter properties, whose JSDoc documents the property.
   * Each is `{ name, trailing }`, where `trailing` tells whether only hidden parameters follow it.
   */
  private hiddenParams(decl: ts.Node) {
    const { ts } = this
    if (!ts.isFunctionLike(decl)) return []
    const params = decl.parameters.filter(param => !(ts.isIdentifier(param.name) && param.name.text === 'this'))
    const hidden = params.map(param => {
      if (ts.isConstructorDeclaration(decl) && ts.isParameterPropertyDeclaration(param, decl)) return false
      const blocks = (param as { jsDoc?: ts.JSDoc[] }).jsDoc ?? []
      return blocks.some(block => block.tags?.some(tag => tag.tagName.text === 'hidden'))
    })
    return params.flatMap((param, index) => hidden[index]
      ? [{ name: param.name.getText(), trailing: hidden.slice(index).every(Boolean) }]
      : [])
  }

  /** The trailing hidden parameters of the first signature declaration (see {@link hiddenParams}), if any. */
  private trailingHiddenParams(decls: readonly ts.Node[]) {
    const decl = decls.find(decl => this.ts.isFunctionLike(decl))
    const names = decl ? this.hiddenParams(decl).filter(param => param.trailing).map(param => param.name) : []
    return names.length ? names : undefined
  }

  private getStabilityTag(decls: ts.Node[]): Exclude<Stability, 'stable'> | undefined {
    const names = new Set(decls.flatMap(decl => this.ts.getJSDocTags(decl).map(tag => tag.tagName.text)))
    return STABILITY_TAGS.find(name => names.has(name))
  }

  /**
   * Resolves the names in the signature of an entry (see {@link ApiEntry.references}). A name is
   * a chain of identifiers joined by `.`, outside string literals, which is not the right side of
   * another name, nor a member or parameter name: a name followed by `:` or `?:` that starts the
   * signature or follows `{`, `;`, `,`, `(`, `readonly` or `...`. A name resolves to:
   * 1. the entry or enum member of the symbol that it names in the scope of the declaration;
   * 2. the entry whose path is the name, within the containers of the entry from the innermost
   *    one, as types are printed relative to the scope of their declaration, such as `Settled`
   *    for `Fiber.Settled` on `Fiber#settled`.
   */
  private resolveReferences(entry: ApiEntry, location: ts.Node | undefined) {
    const { ts } = this
    const references: Record<string, string> = {}
    const flags = ts.SymbolFlags.Type | ts.SymbolFlags.Value | ts.SymbolFlags.Namespace | ts.SymbolFlags.Alias
    const scope = new Map<string, ts.Symbol>()
    if (location) {
      for (const symbol of this.checker.getSymbolsInScope(location, flags)) {
        if (!scope.has(symbol.name)) scope.set(symbol.name, symbol)
      }
    }
    const containers = [...entry.path.matchAll(/[#.]/g)].map(match => entry.path.slice(0, match.index)).reverse()
    const byPath = (name: string) => {
      for (const container of [...containers, '']) {
        const id = `${entry.module}:${container ? container + '.' : ''}${name}`
        const target = this.entries.get(id)
        if (target && target.stability !== 'internal') return id
      }
    }
    const symbolOf = (parts: string[]) => {
      let symbol = scope.get(parts[0])
      for (const part of parts.slice(1)) {
        if (!symbol) return
        // A symbol in scope may be the local symbol of an export, which has no exports itself.
        const resolved = this.resolveAlias(this.checker.getExportSymbolOfSymbol(symbol))
        symbol = resolved.exports?.get(part as ts.__String)
          ?? (resolved.flags & ts.SymbolFlags.Enum ? undefined : this.checker.getExportsOfModule(resolved).find(item => item.name === part))
      }
      return symbol
    }
    const bySymbol = (parts: string[]) => {
      const symbol = symbolOf(parts)
      return symbol && this.resolveEntryId(symbol)
    }
    // The tokens after which a name followed by `:` is a member or parameter name.
    const prefixes = new Set([
      ts.SyntaxKind.OpenBraceToken, ts.SyntaxKind.SemicolonToken, ts.SyntaxKind.CommaToken,
      ts.SyntaxKind.OpenParenToken, ts.SyntaxKind.ReadonlyKeyword, ts.SyntaxKind.DotDotDotToken,
    ])
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, entry.signature)
    const tokens: { kind: ts.SyntaxKind; text: string }[] = []
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      tokens.push({ kind, text: scanner.getTokenText() })
    }
    for (let index = 0; index < tokens.length; index++) {
      if (tokens[index].kind !== ts.SyntaxKind.Identifier || tokens[index - 1]?.kind === ts.SyntaxKind.DotToken) continue
      const parts = [tokens[index].text]
      while (tokens[index + 1]?.kind === ts.SyntaxKind.DotToken && tokens[index + 2]?.kind === ts.SyntaxKind.Identifier) {
        parts.push(tokens[index + 2].text)
        index += 2
      }
      const next = tokens[index + 1]?.kind
      const labeled = next === ts.SyntaxKind.ColonToken || (next === ts.SyntaxKind.QuestionToken && tokens[index + 2]?.kind === ts.SyntaxKind.ColonToken)
      const previous = tokens[index - parts.length * 2 + 1]?.kind
      if (labeled && (previous === undefined || prefixes.has(previous))) continue
      for (let length = parts.length; length > 0; length--) {
        const name = parts.slice(0, length).join('.')
        if (name in references) continue
        const id = bySymbol(parts.slice(0, length)) ?? byPath(name)
        if (id) references[name] = id
      }
    }
    return references
  }

  /**
   * The non-internal member keyed by a unique symbol on the instances of a class or interface,
   * such as `cordis:Context#[symbols.services]` for `ctx[Context.services]`, where `ctx` is the
   * instance name declared by `@instance` and the static `Context.services` holds the symbol.
   * The symbol of the key is the type of its initializer, or else its declared type.
   */
  private resolveKeyedMember(instance: string, key: string) {
    const { ts } = this
    const owner = [...this.entries.values()].find(entry => entry.jsdoc?.instance === instance)
    const ownerDecl = owner && this.entryMeta.get(owner.id)?.decls.find(decl => ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl))
    const keyDecl = this.entryMeta.get(key)?.decls[0]
    if (!ownerDecl?.name || !keyDecl) return
    const initializer = (ts.isPropertyDeclaration(keyDecl) || ts.isVariableDeclaration(keyDecl)) ? keyDecl.initializer : undefined
    const keyType = this.checker.getTypeAtLocation(initializer ?? keyDecl)
    if (!(keyType.flags & ts.TypeFlags.UniqueESSymbol)) return
    const ownerSymbol = this.checker.getSymbolAtLocation(ownerDecl.name)
    if (!ownerSymbol) return
    const name = (keyType as ts.UniqueESSymbolType).escapedName
    const property = this.checker.getPropertiesOfType(this.checker.getDeclaredTypeOfSymbol(ownerSymbol)).find(item => item.escapedName === name)
    const id = property && this.resolveEntryId(property)
    return id && this.entries.get(id)?.stability !== 'internal' ? id : undefined
  }

  /** Whether a symbol is the class `EventEmitter` exported by the package `cordis`. */
  private isEventEmitter(symbol: ts.Symbol | undefined) {
    if (!symbol) return false
    symbol = this.resolveAlias(symbol)
    let result = this.emitterCache.get(symbol)
    if (result === undefined) {
      result = symbol.name === 'EventEmitter'
        && !!(symbol.flags & this.ts.SymbolFlags.Class)
        && !!symbol.declarations?.some(decl => this.extractPackageNameFromFile(decl.getSourceFile().fileName) === 'cordis')
      this.emitterCache.set(symbol, result)
    }
    return result
  }

  /**
   * The event map of a reference to the cordis `EventEmitter` with type arguments, such as
   * `Fiber.Events` for `EventEmitter<Fiber.Events>`: the interface of its first type argument,
   * if the argument names one.
   */
  private eventMapOf(node: ts.Node) {
    const { ts } = this
    let target: ts.Node | undefined
    let args: ts.NodeArray<ts.TypeNode> | undefined
    if (ts.isTypeReferenceNode(node)) [target, args] = [node.typeName, node.typeArguments]
    else if (ts.isExpressionWithTypeArguments(node) || ts.isNewExpression(node)) [target, args] = [node.expression, node.typeArguments]
    const arg = args?.[0]
    if (!target || !arg || !ts.isTypeReferenceNode(arg) || !this.isEventEmitter(this.checker.getSymbolAtLocation(target))) return
    const symbol = this.checker.getSymbolAtLocation(arg.typeName)
    const map = symbol && this.resolveAlias(symbol)
    return map && map.flags & ts.SymbolFlags.Interface ? map : undefined
  }

  /** The event maps of the references to the cordis `EventEmitter` within a node (see {@link eventMapOf}). */
  private eventMapsIn(node: ts.Node) {
    const maps: ts.Symbol[] = []
    const visit = (child: ts.Node) => {
      const map = this.eventMapOf(child)
      if (map && !maps.includes(map)) maps.push(map)
      this.ts.forEachChild(child, visit)
    }
    visit(node)
    return maps
  }

  /**
   * Marks the events: the method and property members of the event maps, which are the
   * interfaces passed as the type argument of the cordis `EventEmitter` anywhere in the program,
   * including the declaration files of dependencies, such as `Events` for
   * `Pick<EventEmitter<Events>, 'on'>`. An event that is not internal requires documentation.
   */
  private markEvents() {
    const mapDecls = new Set<ts.Node>()
    for (const sourceFile of this.program.getSourceFiles()) {
      if (this.program.isSourceFileDefaultLibrary(sourceFile) || !sourceFile.text.includes('EventEmitter')) continue
      for (const map of this.eventMapsIn(sourceFile)) {
        for (const decl of map.declarations ?? []) mapDecls.add(decl)
      }
    }
    for (const [id, { decls }] of this.entryMeta) {
      const entry = this.entries.get(id)
      if (!entry || (entry.kind !== 'method' && entry.kind !== 'property')) continue
      if (!decls.some(decl => decl.parent && mapDecls.has(decl.parent))) continue
      entry.event = true
      const jsdoc: JsDocMeta = { ...entry.jsdoc, isEvent: true }
      if (entry.stability !== 'internal' && !jsdoc.required) {
        jsdoc.required = true
        jsdoc.documented = this.declHasValidDoc(decls[0])
      }
      if (this.hasTrailingNext(decls[0])) jsdoc.eventHasNext = true
      entry.jsdoc = jsdoc
    }
  }

  /** Whether the call signature of an event declaration has a trailing parameter `next`. */
  private hasTrailingNext(decl: ts.Node) {
    const { ts } = this
    const sig = ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl)
      ? this.checker.getSignatureFromDeclaration(decl)
      : this.checker.getTypeAtLocation(decl).getCallSignatures()[0]
    return sig?.parameters.at(-1)?.name === 'next'
  }

  /**
   * Resolves the reference of an `@expandType` or `@preventExpand` tag of an entry: an entry id, or a path resolved
   * against the containers of the entry from the innermost one, such as `Fiber.Settled` and
   * then `Settled` for `Fiber#settled`.
   */
  private resolveExpand(entry: ApiEntry, reference: string) {
    if (reference.includes(':')) return this.entries.get(reference)
    const containers = [...entry.path.matchAll(/[#.]/g)].map(match => entry.path.slice(0, match.index)).reverse()
    for (const container of [...containers, '']) {
      const target = this.entries.get(`${entry.module}:${container ? container + '.' : ''}${reference}`)
      if (target) return target
    }
  }

  /**
   * The types declared by the `@expandType` tags of the declarations of an overload, resolved
   * against the containers of the entry, or of its origin for an inherited entry, as the tags
   * are written there. Invalid tags are omitted; they are reported on the entry that declares them.
   */
  private overloadExpands(entry: ApiEntry, decls: readonly ts.Node[]): ApiDocExpand[] {
    const base = (entry.origin && this.entries.get(entry.origin)) || entry
    const items: ApiDocExpand[] = []
    for (const decl of decls) {
      for (const tag of this.getOwnJsDocTags(decl)) {
        if (tag.tagName.text !== 'expandType') continue
        const item = this.resolveExpandType(base, decls, this.commentText(tag.comment))
        if ('id' in item && !items.some(other => other.id === item.id)) items.push({ ...item, code: this.declarationCode(item.id) })
      }
    }
    return items
  }

  /** Splits the text of an expansion tag into its words: a reference and a mode, or a mode. */
  private expandWords(text: string) {
    return text.split(/\s+/).filter(Boolean)
  }

  /**
   * Resolves an `@expandType <reference> [mode]` tag of an entry declared by `decls` (see
   * {@link ApiDocExpand.mode} for the default mode), or returns the reason of its invalidity.
   */
  private resolveExpandType(entry: ApiEntry, decls: readonly ts.Node[], text: string): { id: string; mode: ExpandMode } | { reason: InvalidExpandTag['reason'] } {
    const [reference, mode, ...rest] = this.expandWords(text)
    const target = reference === undefined ? undefined : this.resolveExpand(entry, reference)
    if (!target) return { reason: 'unresolved' }
    if (target.kind !== 'type' && target.kind !== 'interface') return { reason: 'not-type' }
    if (rest.length || (mode !== undefined && !EXPAND_MODES.has(mode))) return { reason: 'invalid-mode' }
    if (mode && mode !== 'code' && target.kind !== 'interface') return { reason: 'not-interface' }
    const parameter = this.parameterRefers(decls, target.id)
    if (mode === 'list' && !parameter) return { reason: 'no-parameter' }
    return { id: target.id, mode: (mode as ExpandMode | undefined) ?? (target.kind === 'interface' && parameter ? 'list' : 'code') }
  }

  /** Whether the type of a parameter of a declaration refers to the entry with the id. */
  private parameterRefers(decls: readonly ts.Node[], id: string) {
    const { ts } = this
    let found = false
    const visit = (node: ts.Node) => {
      if (found) return
      if (ts.isTypeReferenceNode(node)) {
        const symbol = this.checker.getSymbolAtLocation(node.typeName)
        if (symbol && this.resolveAlias(symbol).declarations?.some(decl => this.declToEntry.get(decl)?.entry.id === id)) {
          found = true
          return
        }
      }
      ts.forEachChild(node, visit)
    }
    for (const decl of decls) {
      const signature = ts.isFunctionLike(decl) ? decl
        : (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) && decl.type && ts.isFunctionTypeNode(decl.type) ? decl.type
          : undefined
      for (const param of signature?.parameters ?? []) {
        if (param.type) visit(param.type)
      }
    }
    return found
  }

  /**
   * Resolves the expansion tags of the entries:
   * - `expanded`: the types of the `@expandType` tags of each entry;
   * - `typeExpands`: the modes of the type aliases and interfaces with an `@expand` tag;
   * - `prevented`: the types of the `@preventExpand` tags of each entry, which have `@expand` tags.
   *
   * Invalid tags are recorded in the JSDoc metadata of their entries.
   */
  private resolveExpansions() {
    const expanded = new Map<string, { id: string; mode: ExpandMode }[]>()
    const typeExpands = new Map<string, ExpandMode>()
    const prevented = new Map<string, string[]>()
    const invalid = (entry: ApiEntry, item: InvalidExpandTag) => {
      entry.jsdoc!.invalidExpandTags = [...entry.jsdoc!.invalidExpandTags ?? [], item]
    }
    for (const entry of this.entries.values()) {
      const text = entry.jsdoc?.expand
      if (text === undefined) continue
      const [mode, ...rest] = this.expandWords(text)
      if (entry.kind !== 'type' && entry.kind !== 'interface') invalid(entry, { tag: 'expand', name: text, reason: 'not-declaration' })
      else if (rest.length || (mode !== undefined && !EXPAND_MODES.has(mode))) invalid(entry, { tag: 'expand', name: text, reason: 'invalid-mode' })
      else if (mode && mode !== 'code' && entry.kind !== 'interface') invalid(entry, { tag: 'expand', name: text, reason: 'not-interface' })
      else typeExpands.set(entry.id, (mode as ExpandMode | undefined) ?? (entry.kind === 'interface' ? 'list' : 'code'))
    }
    for (const entry of this.entries.values()) {
      const decls = this.entryMeta.get(entry.id)?.decls ?? []
      const items: { id: string; mode: ExpandMode }[] = []
      for (const text of entry.jsdoc?.expandTypes ?? []) {
        const item = this.resolveExpandType(entry, decls, text)
        if ('reason' in item) invalid(entry, { tag: 'expandType', name: text, reason: item.reason })
        else if (!items.some(other => other.id === item.id)) items.push(item)
      }
      if (items.length) expanded.set(entry.id, items)
      const ids: string[] = []
      for (const reference of entry.jsdoc?.preventExpands ?? []) {
        const target = this.resolveExpand(entry, reference)
        if (!target) invalid(entry, { tag: 'preventExpand', name: reference, reason: 'unresolved' })
        else if (!typeExpands.has(target.id)) invalid(entry, { tag: 'preventExpand', name: reference, reason: 'not-expanded' })
        else if (!ids.includes(target.id)) ids.push(target.id)
      }
      if (ids.length) prevented.set(entry.id, ids)
    }
    return { expanded, typeExpands, prevented }
  }

  /** The source text of the type alias and interface declarations of an entry (see {@link ApiDocExpand.code}). */
  private declarationCode(id: string) {
    const { ts } = this
    const decls = (this.entryMeta.get(id)?.decls ?? []).filter(decl => ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl))
    return decls.map((decl) => {
      const sourceFile = decl.getSourceFile()
      const start = decl.getStart(sourceFile)
      const { character } = sourceFile.getLineAndCharacterOfPosition(start)
      const text = decl.getText(sourceFile).replace(/^(?:(?:export|declare)\s+)+/, '')
      return text.split('\n').map((line, index) => index ? line.replace(new RegExp(`^ {0,${character}}`), '') : line).join('\n')
    }).join('\n\n')
  }

  /**
   * The stability and deprecation of an entry declared by `decls`, with the public `overloads`
   * of a callable entry:
   * - the stability tag of the entry takes precedence over the stability of its container;
   * - an entry with several overloads is deprecated when its container is, when all of its
   *   overloads are, or when one of its other declarations is tagged with `@deprecated`, and
   *   otherwise lists its deprecated overloads (`deprecatedOverloads`); an overload is
   *   deprecated when all of its declarations are tagged;
   * - another entry is deprecated when its container is or any of `decls` is tagged.
   */
  private getStatus(decls: ts.Node[], inherited: Inherited, overloads: Overload[] = []): Pick<ApiEntry, 'stability' | 'tag' | 'deprecated' | 'deprecatedOverloads'> {
    const tag = this.getStabilityTag(decls)
    const stability: Stability = tag ?? inherited.stability ?? 'stable'
    const tagged = (decl: ts.Node) => this.ts.getJSDocTags(decl).some(tag => tag.tagName.text === 'deprecated')
    if (overloads.length < 2) {
      const deprecated = inherited.deprecated || decls.some(tagged)
      return { stability, tag, ...(deprecated ? { deprecated: true } : {}) }
    }
    const overloadDecls = new Set(overloads.flatMap(overload => overload.decls))
    const deprecatedOverloads = overloads
      .filter(overload => overload.decls.length && overload.decls.every(tagged))
      .map(overload => overload.signature)
    const deprecated = inherited.deprecated
      || deprecatedOverloads.length === overloads.length
      || decls.some(decl => !overloadDecls.has(decl) && tagged(decl))
    if (deprecated) return { stability, tag, deprecated: true }
    return { stability, tag, ...(deprecatedOverloads.length ? { deprecatedOverloads } : {}) }
  }

  /** The stability and deprecation that an entry passes to its members. */
  private toInherited(entry: { stability: Stability; deprecated?: boolean }): Inherited {
    return {
      ...(entry.stability !== 'stable' ? { stability: entry.stability } : {}),
      ...(entry.deprecated ? { deprecated: true } : {}),
    }
  }

  private hasModifier(decl: ts.Node, flag: ts.ModifierFlags) {
    return !!(this.ts.getCombinedModifierFlags(decl as ts.Declaration) & flag)
  }

  private keepModifiers(decl: ts.HasModifiers) {
    const { SyntaxKind } = this.ts
    const dropped = new Set([SyntaxKind.ExportKeyword, SyntaxKind.DefaultKeyword, SyntaxKind.DeclareKeyword])
    return decl.modifiers?.filter((m): m is ts.Modifier => this.ts.isModifier(m) && !dropped.has(m.kind))
  }

  /**
   * The heritage clauses of an interface without the base types that are expanded into
   * inherited members (see {@link shouldExpandHeritage}), which represent them.
   */
  private getInterfaceHeritage(decl: ts.InterfaceDeclaration) {
    return decl.heritageClauses?.flatMap((clause) => {
      if (clause.token !== this.ts.SyntaxKind.ExtendsKeyword) return [clause]
      const types = clause.types.filter(expr => !this.shouldExpandHeritage(this.checker.getTypeAtLocation(expr), expr))
      return types.length ? [this.ts.factory.updateHeritageClause(clause, types)] : []
    }) ?? []
  }

  private getHeader(decl: ts.Declaration): string | undefined {
    const { factory } = this.ts
    const sourceFile = decl.getSourceFile()
    if (this.ts.isClassDeclaration(decl)) {
      const { name, typeParameters, heritageClauses } = decl
      return this.print(factory.updateClassDeclaration(decl, this.keepModifiers(decl), name, typeParameters, heritageClauses, []), sourceFile)
    } else if (this.ts.isInterfaceDeclaration(decl)) {
      const { name, typeParameters } = decl
      const heritageClauses = this.getInterfaceHeritage(decl)
      return this.print(factory.updateInterfaceDeclaration(decl, this.keepModifiers(decl), name, typeParameters, heritageClauses, []), sourceFile)
    } else if (this.ts.isTypeAliasDeclaration(decl)) {
      return this.print(factory.updateTypeAliasDeclaration(decl, this.keepModifiers(decl), decl.name, decl.typeParameters, decl.type), sourceFile)
    } else if (this.ts.isEnumDeclaration(decl)) {
      return this.print(factory.updateEnumDeclaration(decl, this.keepModifiers(decl), decl.name, decl.members), sourceFile)
    } else if (this.ts.isModuleDeclaration(decl) || this.ts.isSourceFile(decl)) {
      return 'namespace'
    } else if (this.ts.isVariableDeclaration(decl)) {
      const flags = decl.parent.flags
      const keyword = flags & this.ts.NodeFlags.Const ? 'const' : flags & this.ts.NodeFlags.Let ? 'let' : 'var'
      const type = this.checker.getTypeAtLocation(decl.name)
      return `${keyword} ${decl.name.getText()}: ${this.ownSymbolType(type, decl) ?? this.formatVariableType(type, sourceFile)}`
    } else if (this.ts.isExportAssignment(decl)) {
      const type = this.checker.getTypeAtLocation(decl.expression)
      return `declare const _default: ${this.formatVariableType(type, sourceFile)}\nexport default _default`
    }
  }

  /**
   * `unique symbol` for the unique symbol type that a declaration declares itself, which the
   * checker prints as `typeof <name>`, such as `static readonly services: unique symbol`.
   */
  private ownSymbolType(type: ts.Type, decl: ts.Declaration) {
    if (type.flags & this.ts.TypeFlags.UniqueESSymbol && type.symbol?.valueDeclaration === decl) return 'unique symbol'
  }

  private formatVariableType(type: ts.Type, sourceFile: ts.SourceFile): string {
    return this.typeToString(type, sourceFile, this.ts.NodeBuilderFlags.MultilineObjectLiterals)
      .replace(/^( +)/gm, spaces => ' '.repeat(Math.ceil(spaces.length / 2)))
  }

  /**
   * Print a type like `checker.typeToString()`, normalized by {@link normalizeTypeNode}.
   */
  private typeToString(type: ts.Type, sourceFile?: ts.SourceFile, flags = this.ts.NodeBuilderFlags.None) {
    const { NodeBuilderFlags } = this.ts
    const node = this.checker.typeToTypeNode(type, undefined, this.nodeBuilderFlags | NodeBuilderFlags.IgnoreErrors | flags)
    if (!node) return this.checker.typeToString(type, undefined, this.formatFlags)
    return this.printer.printNode(this.ts.EmitHint.Unspecified, this.normalizeTypeNode(node), sourceFile!)
  }

  /**
   * Print a signature like `checker.signatureToString()`, normalized by {@link normalizeTypeNode}.
   */
  private signatureToString(signature: ts.Signature) {
    const { NodeBuilderFlags, SyntaxKind } = this.ts
    const node = this.checker.signatureToSignatureDeclaration(
      signature,
      SyntaxKind.CallSignature,
      undefined,
      this.nodeBuilderFlags | NodeBuilderFlags.IgnoreErrors | NodeBuilderFlags.WriteTypeParametersInQualifiedName,
    )
    if (!node) return this.checker.signatureToString(signature, undefined, this.formatFlags)
    // `checker.signatureToString()` prints on a single line and without the trailing semicolon.
    return this.printer.printNode(this.ts.EmitHint.Unspecified, this.normalizeTypeNode(node), undefined!)
      .replace(/\n */g, ' ')
      .replace(/;$/, '')
  }

  /**
   * Normalize a type node printed by the checker, so that equal types have the same text:
   * - The constituents of every union are sorted by their printed text, followed by `null` and
   *   `undefined`. The checker orders them by the creation order of their types, which depends
   *   on the order in which the program is checked, so an unrelated change of the program may
   *   reorder them.
   * - The trailing type arguments equal to the defaults of their type parameters are omitted
   *   (see {@link omitDefaultArguments}). The checker prints all type arguments of a type,
   *   including those that the source omits.
   */
  private normalizeTypeNode<T extends ts.Node>(node: T): T {
    const { ts } = this
    const rank = (text: string) => text === 'null' ? 1 : text === 'undefined' ? 2 : 0
    const result = ts.transform(node, [context => {
      const visit = (node: ts.Node): ts.Node => {
        node = ts.visitEachChild(node, visit, context)
        if (ts.isTypeReferenceNode(node) || ts.isImportTypeNode(node)) return this.omitDefaultArguments(node, context)
        if (!ts.isUnionTypeNode(node)) return node
        const types = node.types
          .map(type => ({ type, text: this.printTypeNode(type) }))
          .sort((a, b) => rank(a.text) - rank(b.text) || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
          .map(({ type }) => type)
        return context.factory.updateUnionTypeNode(node, context.factory.createNodeArray(types))
      }
      return node => visit(node) as T
    }])
    const [transformed] = result.transformed
    result.dispose()
    return transformed
  }

  private printTypeNode(node: ts.Node) {
    return this.printer.printNode(this.ts.EmitHint.Unspecified, node, undefined!)
  }

  /**
   * Omit the trailing type arguments of a reference that are equal to the defaults of their type
   * parameters, such as `Component<any, any>` to `Component` for `type Component<T = any, U = T>`.
   * The type arguments are already normalized.
   */
  private omitDefaultArguments(node: ts.TypeReferenceNode | ts.ImportTypeNode, context: ts.TransformationContext) {
    const { ts } = this
    const args = [...node.typeArguments ?? []]
    const decl = args.length ? this.referencedSymbol(node)?.declarations?.find(decl => {
      // A function or a variable may share the symbol of a type.
      return (ts.isClassLike(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) && decl.typeParameters
    }) as ts.ClassLikeDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration | undefined : undefined
    const params = decl?.typeParameters?.map(param => this.checker.getTypeAtLocation(param))
    if (!params || params.length < args.length) return node
    while (args.length) {
      const value = this.defaultArgument(params, args.slice(0, -1), context)
      if (!value || !this.isSameTypeNode(value, args.at(-1)!)) break
      args.pop()
    }
    if (args.length === node.typeArguments!.length) return node
    const list = args.length ? context.factory.createNodeArray(args) : undefined
    return ts.isTypeReferenceNode(node)
      ? context.factory.updateTypeReferenceNode(node, node.typeName, list)
      : context.factory.updateImportTypeNode(node, node.argument, node.attributes, node.qualifier, list, node.isTypeOf)
  }

  /**
   * The normalized default of the type parameter that follows the type arguments `args`, which
   * replace the preceding type parameters in it, such as `string` for `U` of `<T, U = T>` after
   * the argument `string`.
   */
  private defaultArgument(params: ts.Type[], args: ts.TypeNode[], context: ts.TransformationContext) {
    const { ts } = this
    const param = params[args.length]
    // A default may refer to its own generic type, such as `interface Tree<T = Tree<any>>`.
    if (this.activeDefaults.has(param)) return
    const type = this.checker.getDefaultFromTypeParameter(param)
    const node = type && this.checker.typeToTypeNode(type, undefined, this.nodeBuilderFlags | ts.NodeBuilderFlags.IgnoreErrors)
    if (!node) return
    const substitute = (node: ts.Node): ts.Node => {
      const symbol = ts.isTypeReferenceNode(node) ? this.referencedSymbol(node) : undefined
      const index = symbol ? params.findIndex(param => param.symbol === symbol) : -1
      return args[index] ?? ts.visitEachChild(node, substitute, context)
    }
    this.activeDefaults.add(param)
    try {
      return this.normalizeTypeNode(substitute(node))
    } finally {
      this.activeDefaults.delete(param)
    }
  }

  /**
   * Whether two normalized type nodes have the same text and refer to the same symbols. Types of
   * the same name that are declared in different modules have the same text.
   */
  private isSameTypeNode(a: ts.Node, b: ts.Node) {
    if (this.printTypeNode(a) !== this.printTypeNode(b)) return false
    const symbolsOf = (root: ts.Node) => {
      const symbols: (ts.Symbol | undefined)[] = []
      const visit = (node: ts.Node) => {
        if (this.ts.isTypeReferenceNode(node) || this.ts.isImportTypeNode(node) || this.ts.isTypeQueryNode(node)) symbols.push(this.referencedSymbol(node))
        this.ts.forEachChild(node, visit)
      }
      visit(root)
      return symbols
    }
    const symbols = symbolsOf(b)
    return symbolsOf(a).every((symbol, index) => symbol === symbols[index])
  }

  /** The symbol that a type node printed by the checker refers to. */
  private referencedSymbol(node: ts.TypeReferenceNode | ts.ImportTypeNode | ts.TypeQueryNode) {
    const { ts } = this
    const name = ts.isTypeReferenceNode(node) ? node.typeName : ts.isTypeQueryNode(node) ? node.exprName : node.qualifier
    if (!name || ts.isImportTypeNode(name)) return
    // The checker records the symbols of the identifiers that it creates in an internal field,
    // as `checker.getSymbolAtLocation()` does not resolve nodes outside a source file.
    const { symbol } = (ts.isQualifiedName(name) ? name.right : name) as { symbol?: ts.Symbol }
    return symbol && this.resolveAlias(symbol)
  }

  /** The public overloads, excluding the implementation, grouped by their distinct signatures. */
  private getOverloads(decls: Declaration[], format = (text: string) => text) {
    const overloads = decls.filter(decl => !decl.body)
    return this.groupOverloads((overloads.length ? overloads : decls).map((decl) => {
      const signature = this.checker.getSignatureFromDeclaration(decl as ts.SignatureDeclaration)
      return { signature: format(signature ? this.signatureToString(signature) : this.print(decl)), decl }
    }))
  }

  private groupOverloads(items: { signature: string; decl?: ts.Node }[]): Overload[] {
    const groups = new Map<string, Overload>()
    for (const { signature, decl } of items) {
      let group = groups.get(signature)
      if (!group) groups.set(signature, group = { signature, decls: [] })
      if (decl) group.decls.push(decl)
    }
    return [...groups.values()]
  }

  /** The documentation source of an entry, or `undefined` if documentation is not extracted. */
  private docSource(decls: readonly ts.Node[], overloads?: Overload[]): DocSource | undefined {
    if (!this.docs) return
    return { decls: [...new Set(decls)], ...(overloads && overloads.length > 1 ? { overloads } : {}) }
  }

  private getKind(symbol: ts.Symbol): ApiKind {
    const { SymbolFlags } = this.ts
    if (symbol.flags & SymbolFlags.Class) return 'class'
    if (symbol.flags & SymbolFlags.Function) return 'function'
    if (symbol.flags & SymbolFlags.Enum) return 'enum'
    if (symbol.flags & SymbolFlags.Variable) return 'variable'
    if (symbol.declarations?.some(decl => this.ts.isExportAssignment(decl))) return 'variable'
    if (symbol.flags & SymbolFlags.Interface) return 'interface'
    if (symbol.flags & SymbolFlags.TypeAlias) return 'type'
    return 'namespace'
  }

  /**
   * Replace absolute paths in `import("...")` types, so that a signature does
   * not depend on the location of the workspace.
   */
  private relativize(signature: string) {
    return signature.replace(/\bimport\("([^"]+)"\)/g, (_, path: string) => {
      const index = path.lastIndexOf('/node_modules/')
      if (index >= 0) {
        path = path.slice(index + 14).replace(/\/index$/, '').replace(/\.d\.[cm]?ts$|\.[cm]?[jt]sx?$/, '')
      } else if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) {
        path = relative(this.root, path).split(sep).join('/')
      }
      return `import("${path}")`
    })
  }

  private declHasValidDoc(decl: ts.Node): boolean {
    const blocks = this.getJsDocBlocks(decl)
    for (const doc of blocks) {
      if (this.commentText(doc.comment).length > 0) return true
      for (const tag of doc.tags ?? []) {
        if (tag.tagName.text === 'see' || tag.tagName.text === 'deprecated') return true
      }
    }
    return false
  }

  private collectBindingNames(name: ts.BindingName, target: Set<string>) {
    const { ts } = this
    if (ts.isIdentifier(name)) {
      target.add(name.text)
    } else {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) this.collectBindingNames(el.name, target)
      }
    }
  }

  private extractJsDocMeta(
    decls: Declaration[],
    options: {
      kind: ApiKind
      name: string
      required: boolean
      underscoreRequired?: boolean
      /** Whether the entry is a member with a symbol key, whose `@hidden` tag is not recorded. */
      symbolKeyed?: boolean
      /** The stability and deprecation of the container whose tags the entry inherits. */
      container?: Inherited
    },
  ): JsDocMeta | undefined {
    const { ts } = this
    const { kind, name, required, underscoreRequired = false, symbolKeyed = false, container } = options
    const meta: JsDocMeta = {}
    if (required) meta.required = true
    if (underscoreRequired) meta.underscoreRequired = true
    // An overloaded callable is hidden when all of its overloads are tagged, as in the documentation.
    const callables = decls.filter(decl => ts.isFunctionLike(decl))
    const hidden = callables.length > 1
      ? callables.every(decl => this.hasTag(decl, 'hidden'))
      : decls.some(decl => this.hasTag(decl, 'hidden'))
    if (hidden && !symbolKeyed) meta.hidden = true

    if (required) {
      meta.documented = decls.length > 0 && this.declHasValidDoc(decls[0])
    }

    const invalidModifierTags = new Set<string>()
    const typedTags = new Set<string>()
    const invalidParamMap = new Map<string, InvalidParamTag>()
    const redundantStabilityMap = new Map<string, RedundantStabilityTag>()
    let eventDispatch: string | undefined

    // Collect valid parameter names (and public/protected constructor parameter properties) for `@param` validation.
    let isCallable = false
    const validParamNames = new Set<string>()
    const paramPropNames = new Set<string>()
    for (const decl of decls) {
      if (ts.isFunctionLike(decl) || ts.isCallSignatureDeclaration(decl) || ts.isConstructSignatureDeclaration(decl)) {
        isCallable = true
        for (const { name, trailing } of this.hiddenParams(decl)) {
          if (!trailing) invalidParamMap.set(`hidden-not-trailing\0${name}`, { name, reason: 'hidden-not-trailing' })
        }
        for (const param of decl.parameters) {
          if (ts.isIdentifier(param.name) && param.name.text === 'this') continue
          this.collectBindingNames(param.name, validParamNames)
          if (
            ts.isConstructorDeclaration(decl)
            && ts.isParameterPropertyDeclaration(param, decl)
            && !this.hasModifier(param, ts.ModifierFlags.Private)
            && ts.isIdentifier(param.name)
          ) {
            paramPropNames.add(param.name.text)
          }
        }
      } else if (
        ts.isPropertyDeclaration(decl)
        || ts.isPropertySignature(decl)
        || ts.isVariableDeclaration(decl)
        || ts.isGetAccessorDeclaration(decl)
      ) {
        const type = this.checker.getTypeAtLocation(decl)
        const sigs = type.getCallSignatures()
        if (sigs.length) {
          isCallable = true
          for (const sig of sigs) {
            for (const param of sig.parameters) {
              if (param.name !== 'this') validParamNames.add(param.name)
            }
          }
        }
      }
    }

    const underscoreExperimentalExempt = UNDERSCORE_KINDS.has(kind)
      && name.startsWith('_')
      && container?.stability === 'experimental'

    const expandTypes: string[] = []
    const preventExpands: string[] = []
    let expand: string | undefined
    const invalidInstanceMap = new Map<string, InvalidInstanceTag>()
    const invalidRenameMap = new Map<string, InvalidRenameTag>()
    for (const decl of decls) {
      const stabilityTags: ts.JSDocTag[] = []
      const seenStability = new Map<StabilityTag, number>()
      for (const tag of this.getOwnJsDocTags(decl)) {
        const tagName = tag.tagName.text
        if (MODIFIER_TAGS.has(tagName) && this.commentText(tag.comment).length > 0) {
          invalidModifierTags.add(tagName)
        }
        if ((ts.isJSDocParameterTag(tag) || ts.isJSDocReturnTag(tag)) && tag.typeExpression) {
          typedTags.add(`@${tagName}`)
        }
        if (ts.isJSDocParameterTag(tag)) {
          let root: ts.EntityName = tag.name
          while (ts.isQualifiedName(root)) root = root.left
          const rootName = root.text
          const displayName = tag.name.getText()
          let reason: InvalidParamTag['reason'] | undefined
          if (!isCallable) reason = 'non-callable'
          else if (paramPropNames.has(rootName)) reason = 'param-property'
          else if (!validParamNames.has(rootName)) reason = 'unknown'
          if (reason) {
            const key = `${reason}\0${displayName}`
            if (!invalidParamMap.has(key)) invalidParamMap.set(key, { name: displayName, reason })
          }
        }
        if (STABILITY_TAG_SET.has(tagName)) {
          const stab = tagName as StabilityTag
          stabilityTags.push(tag)
          seenStability.set(stab, (seenStability.get(stab) ?? 0) + 1)
        }
        if (tagName === 'expandType') {
          const text = this.commentText(tag.comment)
          if (!expandTypes.includes(text)) expandTypes.push(text)
        }
        if (tagName === 'expand' && expand === undefined) expand = this.commentText(tag.comment)
        if (tagName === 'preventExpand') {
          const reference = this.commentText(tag.comment)
          if (!preventExpands.includes(reference)) preventExpands.push(reference)
        }
        if (tagName === 'instance') {
          const instance = this.commentText(tag.comment)
          let reason: InvalidInstanceTag['reason'] | undefined
          if (!/^[A-Za-z_$][\w$]*$/.test(instance)) reason = 'not-identifier'
          else if (kind !== 'class' && kind !== 'interface') reason = 'not-class'
          else if (meta.instance !== undefined && meta.instance !== instance) reason = 'conflict'
          else meta.instance = instance
          if (reason) invalidInstanceMap.set(`${reason}\0${instance}`, { name: instance, reason })
        }
        if (tagName === 'rename') {
          const rename = this.commentText(tag.comment)
          let reason: InvalidRenameTag['reason'] | undefined
          if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(rename)) reason = 'not-path'
          else if (meta.rename !== undefined && meta.rename !== rename) reason = 'conflict'
          else meta.rename = rename
          if (reason) invalidRenameMap.set(`${reason}\0${rename}`, { name: rename, reason })
        }
        if (tagName === 'dispatch' && eventDispatch === undefined) {
          eventDispatch = this.commentText(tag.comment)
        }
      }

      for (const [stab, count] of seenStability) {
        if (count > 1) {
          redundantStabilityMap.set(`duplicate\0${stab}`, { tag: stab, reason: 'duplicate' })
        }
      }
      // `@internal` shadows `@experimental`; `@deprecated` combines with either.
      if (seenStability.has('internal') && seenStability.has('experimental')) {
        redundantStabilityMap.set('shadowed\0experimental', { tag: 'experimental', reason: 'shadowed' })
      }
      const containerTag = container?.stability
      if (containerTag && seenStability.has(containerTag) && !(containerTag === 'experimental' && underscoreExperimentalExempt)) {
        redundantStabilityMap.set(`inherited\0${containerTag}`, { tag: containerTag, reason: 'inherited' })
      }
      // A `@deprecated` tag with a message is not redundant, as the message is specific to the entry.
      const ownMessage = stabilityTags.some(t => t.tagName.text === 'deprecated' && this.commentText(t.comment).length > 0)
      if (container?.deprecated && seenStability.has('deprecated') && !ownMessage) {
        redundantStabilityMap.set('inherited\0deprecated', { tag: 'deprecated', reason: 'inherited' })
      }
    }

    if (expandTypes.length) meta.expandTypes = expandTypes
    if (expand !== undefined) meta.expand = expand
    if (preventExpands.length) meta.preventExpands = preventExpands
    if (invalidInstanceMap.size) meta.invalidInstanceTags = [...invalidInstanceMap.values()]
    if (invalidRenameMap.size) meta.invalidRenameTags = [...invalidRenameMap.values()]
    if (invalidModifierTags.size) meta.invalidModifierTags = [...invalidModifierTags].sort()
    if (typedTags.size) meta.typedTags = [...typedTags].sort()
    if (invalidParamMap.size) {
      meta.invalidParamTags = [...invalidParamMap.values()]
        .sort((a, b) => a.name.localeCompare(b.name) || a.reason.localeCompare(b.reason))
    }
    if (redundantStabilityMap.size) {
      meta.redundantStabilityTags = [...redundantStabilityMap.values()]
        .sort((a, b) => a.tag.localeCompare(b.tag) || a.reason.localeCompare(b.reason))
    }

    if (eventDispatch !== undefined) meta.eventDispatch = eventDispatch

    return Object.keys(meta).length ? meta : undefined
  }

  private isOverrideMember(classDecl: ts.ClassDeclaration, decl: Declaration, memberName: string | undefined, isStatic: boolean): boolean {
    if (this.hasModifier(decl, this.ts.ModifierFlags.Override)) return true
    if (!classDecl.heritageClauses?.length) return false
    const declName = (decl as ts.ClassElement | ts.TypeElement).name
    const computedKey = declName && this.ts.isComputedPropertyName(declName)
      ? (this.checker.getTypeAtLocation(declName.expression) as ts.UniqueESSymbolType).escapedName
      : undefined
    if (!memberName && !computedKey) return false
    const matches = (type: ts.Type) => {
      if (memberName && type.getProperty(memberName)) return true
      if (computedKey && type.getProperties().some(prop => prop.escapedName === computedKey)) return true
      return false
    }
    for (const clause of classDecl.heritageClauses) {
      for (const expr of clause.types) {
        if (isStatic) {
          if (clause.token !== this.ts.SyntaxKind.ExtendsKeyword) continue
          if (matches(this.checker.getTypeAtLocation(expr.expression))) return true
        } else {
          if (matches(this.checker.getTypeAtLocation(expr))) return true
        }
      }
    }
    return false
  }

  private isProtocolMember(decl: Declaration, name: string): boolean {
    if (this.hasModifier(decl, this.ts.ModifierFlags.Ambient)) return true
    return PROTOCOL_SYMBOL_RE.test(name)
  }

  /** Whether a member declaration has a computed name of a symbol type, such as `[Symbol.iterator]`. */
  private hasSymbolKey(decl: Declaration): boolean {
    const { ts } = this
    const name = (decl as ts.NamedDeclaration).name
    if (!name || !ts.isComputedPropertyName(name)) return false
    return !!(this.checker.getTypeAtLocation(name.expression).flags & ts.TypeFlags.ESSymbolLike)
  }

  /** Whether the JSDoc of a declaration, or of the statement declaring it, has a tag. */
  private hasTag(node: ts.Node, name: string): boolean {
    const { ts } = this
    if (ts.getJSDocTags(node).some(tag => tag.tagName.text === name)) return true
    const target = this.getJsDocTarget(node)
    return target !== node && ts.getJSDocTags(target).some(tag => tag.tagName.text === name)
  }

  private hasDeprecatedTag(node: ts.Node): boolean {
    const { ts } = this
    if (ts.getJSDocTags(node).some(tag => tag.tagName.text === 'deprecated')) return true
    const target = this.getJsDocTarget(node)
    return target !== node && ts.getJSDocTags(target).some(tag => tag.tagName.text === 'deprecated')
  }

  private hasRedundantPublic(decl: ts.Declaration): boolean {
    const { ts } = this
    if (!this.hasModifier(decl, ts.ModifierFlags.Public)) return false
    if (ts.isParameter(decl)) {
      return this.hasModifier(decl, ts.ModifierFlags.Readonly | ts.ModifierFlags.Override)
    }
    return true
  }

  private isMutableArrayTypeNode(node: ts.TypeNode): boolean {
    const { ts } = this
    if (ts.isParenthesizedTypeNode(node)) return this.isMutableArrayTypeNode(node.type)
    if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return false
    if (ts.isArrayTypeNode(node)) return true
    if (ts.isTypeReferenceNode(node)) {
      const type = this.checker.getTypeAtLocation(node)
      return this.checker.isArrayType(type) && type.symbol?.name === 'Array' && !type.aliasSymbol
    }
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
      return node.types.some(part => this.isMutableArrayTypeNode(part))
    }
    return false
  }

  private isMutableArrayType(type: ts.Type): boolean {
    if (this.checker.isArrayType(type) && type.symbol?.name === 'Array') return true
    if (type.isUnion()) return type.types.some(part => this.isMutableArrayType(part))
    return false
  }

  private isWriteTarget(target: ts.Node): boolean {
    const { ts } = this
    let current: ts.Node = target
    while (ts.isParenthesizedExpression(current.parent)) current = current.parent
    const parent = current.parent
    if (!parent) return false
    if (
      ts.isBinaryExpression(parent)
      && parent.left === current
      && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      return true
    }
    if (
      (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
      && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      return true
    }
    if (ts.isDeleteExpression(parent) && parent.expression === current) return true
    if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === current) return true
    return false
  }

  private isMutableArrayUsage(expr: ts.Expression): boolean {
    const { ts } = this
    let ref: ts.Expression = expr
    while (
      ref.parent
      && (ts.isParenthesizedExpression(ref.parent)
        || ts.isNonNullExpression(ref.parent)
        || ts.isAsExpression(ref.parent)
        || ts.isSatisfiesExpression(ref.parent))
    ) {
      ref = ref.parent
    }
    const parent = ref.parent
    if (!parent) return false
    if (ts.isPropertyAccessExpression(parent) && parent.expression === ref) {
      const name = parent.name.text
      if (
        MUTATING_ARRAY_METHODS.has(name)
        && parent.parent
        && ts.isCallExpression(parent.parent)
        && parent.parent.expression === parent
      ) {
        return true
      }
      if (name === 'length' && this.isWriteTarget(parent)) return true
      return false
    }
    if (ts.isElementAccessExpression(parent) && parent.expression === ref) {
      if (
        (ts.isStringLiteral(parent.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(parent.argumentExpression))
        && MUTATING_ARRAY_METHODS.has(parent.argumentExpression.text)
        && parent.parent
        && ts.isCallExpression(parent.parent)
        && parent.parent.expression === parent
      ) {
        return true
      }
      if (this.isWriteTarget(parent)) return true
      return false
    }
    // Passed to a parameter, returned, or initialized into a target expecting a mutable array.
    const contextual = this.checker.getContextualType(ref)
    if (contextual && this.isMutableArrayType(contextual)) return true
    // Assigned to a variable or property whose declared type is a mutable array.
    if (ts.isBinaryExpression(parent) && parent.right === ref && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (this.isMutableArrayType(this.checker.getTypeAtLocation(parent.left))) return true
    }
    return false
  }

  private isParamRequiresMutableArray(
    param: ts.ParameterDeclaration,
    body: ts.Node,
    classDecl?: ts.ClassDeclaration,
  ): boolean {
    const { ts } = this
    if (!ts.isIdentifier(param.name)) return false
    const paramSymbol = this.checker.getSymbolAtLocation(param.name)
    if (!paramSymbol) return false
    const isParamSymbol = (sym: ts.Symbol | undefined) =>
      Boolean(sym && (sym === paramSymbol || sym.valueDeclaration === param))
    let required = false
    const visitBody = (node: ts.Node) => {
      if (required) return
      if (ts.isIdentifier(node) && !this.isNonUsageIdentifier(node)) {
        if (isParamSymbol(this.checker.getSymbolAtLocation(node)) && this.isMutableArrayUsage(node)) {
          required = true
          return
        }
      }
      ts.forEachChild(node, visitBody)
    }
    visitBody(body)
    if (required) return true

    // For constructor parameter properties, also check `this.<prop>` usages across the class.
    if (classDecl && ts.isConstructorDeclaration(param.parent) && ts.isParameterPropertyDeclaration(param, param.parent)) {
      const propName = param.name.text
      const visitClass = (node: ts.Node) => {
        if (required) return
        if (
          ts.isPropertyAccessExpression(node)
          && node.expression.kind === ts.SyntaxKind.ThisKeyword
          && node.name.text === propName
          && isParamSymbol(this.checker.getSymbolAtLocation(node.name))
          && this.isMutableArrayUsage(node)
        ) {
          required = true
          return
        }
        ts.forEachChild(node, visitClass)
      }
      visitClass(classDecl)
    }
    return required
  }

  private findMutableArrayParams(
    publicDecls: Declaration[],
    allDecls: Declaration[] = publicDecls,
    classDecl?: ts.ClassDeclaration,
  ): string[] {
    const { ts } = this
    const result = new Set<string>()
    type CallableDecl = ts.SignatureDeclarationBase & { body?: ts.Node }
    const isCallable = (d: Declaration): d is CallableDecl =>
      ts.isFunctionLike(d) || ts.isCallSignatureDeclaration(d) || ts.isConstructSignatureDeclaration(d)
    const sharedImpl = allDecls.find((d): d is CallableDecl => Boolean(d.body) && isCallable(d))
    const getPositionalParams = (decl: ts.SignatureDeclarationBase) =>
      decl.parameters.filter(p => !(ts.isIdentifier(p.name) && p.name.text === 'this'))

    for (const decl of publicDecls) {
      if (!isCallable(decl)) continue
      const impl = decl.body ? decl : sharedImpl
      const implParams = impl ? getPositionalParams(impl) : undefined
      const params = getPositionalParams(decl)
      for (let i = 0; i < params.length; i++) {
        const param = params[i]
        if (param.dotDotDotToken) continue
        const isMutable = param.type
          ? this.isMutableArrayTypeNode(param.type)
          : this.isMutableArrayType(this.checker.getTypeAtLocation(param))
        if (!isMutable) continue
        const implParam = implParams?.[i]
        if (impl?.body && implParam && !implParam.dotDotDotToken && this.isParamRequiresMutableArray(implParam, impl.body, classDecl)) {
          continue
        }
        const name = ts.isIdentifier(param.name) ? param.name.text : this.print(param.name)
        result.add(name)
      }
    }
    return [...result].sort()
  }

  private registerDeclEntry(
    entry: ApiEntry | undefined,
    allDecls: Declaration[],
    publicDecls: Declaration[],
    inherited: Inherited,
  ) {
    if (!entry) return
    const allDeprecated = entry.stability !== 'internal' && (
      !!inherited.deprecated
      || (publicDecls.length > 1
        ? publicDecls.every(decl => this.hasDeprecatedTag(decl))
        : !!entry.deprecated)
    )
    const partialDeprecated = entry.stability !== 'internal'
      && !allDeprecated
      && publicDecls.length > 1
      && publicDecls.some(decl => this.hasDeprecatedTag(decl))
    const info: DeclEntryInfo = { entry, allDeprecated, partialDeprecated }
    for (const decl of allDecls) {
      if (!this.declToEntry.has(decl)) this.declToEntry.set(decl, info)
    }
  }

  private add(
    entry: Omit<ApiEntry, 'id' | 'file' | 'line' | 'endLine'>,
    primary: ts.Node,
    pkg?: WorkspacePackage,
    decls?: Declaration[],
    docSource?: DocSource,
    contributor: ts.Node = primary,
  ): ApiEntry | undefined {
    const id = `${entry.module}:${entry.path}`
    if (this.entries.has(id)) return
    const ownerPkg = this.findPackageForFile(contributor.getSourceFile().fileName)
    const declaringPackage = ownerPkg && ownerPkg.name !== entry.module && !entry.module.startsWith(`${ownerPkg.name}/`)
      ? ownerPkg.name
      : undefined
    const fullEntry: ApiEntry = {
      id,
      ...entry,
      ...(declaringPackage ? { package: declaringPackage } : {}),
      ...(ownerPkg?.private ? { private: true } : {}),
      signature: this.relativize(entry.signature),
      ...(entry.deprecatedOverloads ? { deprecatedOverloads: entry.deprecatedOverloads.map(signature => this.relativize(signature)) } : {}),
      ...this.location(primary),
      endLine: this.endLine(primary),
    }
    this.entries.set(id, fullEntry)
    if (docSource?.decls.length) this.docSources.set(id, docSource)
    if (pkg && decls && !entry.inherited) {
      this.entryMeta.set(id, { decls, pkg })
    }
    return fullEntry
  }

  private visitSymbol(
    symbol: ts.Symbol,
    module: string,
    path: string,
    name: string,
    pkg: WorkspacePackage,
    inherited: Inherited = {},
    defaultOnly = false,
    fromContainer = false,
  ) {
    const key = symbol.declarations![0]
    if (this.visited.has(key)) return
    this.visited.add(key)
    const kind = this.getKind(symbol)
    const functions = (symbol.declarations ?? []).filter(decl => this.ts.isFunctionDeclaration(decl)) as Declaration[]
    const others = (symbol.declarations ?? []).filter(decl => !this.ts.isFunctionDeclaration(decl)) as Declaration[]
    // The implementation of an overloaded function is not part of the API.
    const overloads = functions.filter(decl => !decl.body)
    const decls = [...overloads.length ? overloads : functions, ...others]
    // Declarations merged from other files, such as module augmentations, are
    // sorted so that the signature does not depend on the order of the program.
    // A bare interface header, such as that of an augmentation or of an interface whose base
    // types are all expanded, adds nothing to the signature of its container.
    const bare = (decl: Declaration) => this.ts.isInterfaceDeclaration(decl) && !this.getInterfaceHeritage(decl).length
    let headers = [...new Set(others.map(decl => this.getHeader(decl)!).filter(Boolean))].sort()
    if (headers.length > 1) {
      const bareHeaders = new Set(others.filter(bare).map(decl => this.getHeader(decl)))
      const filtered = headers.filter(header => !bareHeaders.has(header))
      if (filtered.length) headers = filtered
    }
    const fnName = symbol.name === 'default'
      ? (functions[0] as ts.FunctionDeclaration | undefined)?.name?.text ?? ''
      : symbol.name
    const fnPrefix = defaultOnly && path === 'default'
      ? `export default function${fnName ? ' ' + fnName : ''}`
      : `function ${fnName}`
    const fnOverloads = functions.length ? this.getOverloads(functions, text => `${fnPrefix}${text}`) : []
    const signature = [
      ...fnOverloads.map(overload => overload.signature),
      ...headers,
    ].join('\n')
    const primary = kind === 'class'
      ? decls.find(decl => this.ts.isClassDeclaration(decl))!
      : kind === 'variable'
        ? decls.find(decl => this.ts.isVariableDeclaration(decl) || this.ts.isExportAssignment(decl))!
        : kind === 'enum'
          ? decls.find(decl => this.ts.isEnumDeclaration(decl))!
          : decls[0]
    const status = this.getStatus(decls, inherited, fnOverloads)
    const { stability } = status
    const docRequired = stability !== 'internal' && (kind === 'class' || kind === 'function' || kind === 'variable' || kind === 'enum')
    const docDecls = kind === 'class'
      ? [primary]
      : kind === 'function'
        ? (overloads.length ? overloads : functions)
        : [primary]
    let jsdoc = this.extractJsDocMeta(docDecls, {
      kind,
      name,
      required: docRequired,
      container: fromContainer ? inherited : undefined,
    })
    const hiddenStableMembers = kind === 'enum' ? this.hiddenStableMembers(primary as ts.EnumDeclaration, this.toInherited(status)) : []
    if (hiddenStableMembers.length) jsdoc = { ...jsdoc, hiddenStableMembers }
    const mutableArrayParams = this.findMutableArrayParams(decls, functions)
    const entry = this.add({
      module,
      path,
      name,
      kind,
      ...status,
      signature,
      ...(defaultOnly ? { defaultOnly: true } : {}),
      ...(jsdoc ? { jsdoc } : {}),
      ...(mutableArrayParams.length ? { mutableArrayParams } : {}),
    }, primary, pkg, decls, this.docSource([primary, ...decls], fnOverloads))
    const publicCallDecls = overloads.length ? overloads : functions
    this.registerDeclEntry(entry, (symbol.declarations ?? []) as Declaration[], publicCallDecls.length ? publicCallDecls : decls, inherited)

    const memberInherited = this.toInherited(status)
    if (entry && kind === 'enum' && this.docs) this.collectEnumMembers(entry, primary as ts.EnumDeclaration, memberInherited)
    this.visitMembers(decls, module, path, name, pkg, memberInherited)
    if (symbol.flags & (this.ts.SymbolFlags.ValueModule | this.ts.SymbolFlags.NamespaceModule)) {
      for (const exported of this.checker.getExportsOfModule(symbol)) {
        const target = this.resolveAlias(exported)
        // Static class members also appear in `getExportsOfModule` for class+namespace merges;
        // `visitMembers` already handles them (including excluding `private` members).
        if (target.declarations?.every(decl => this.ts.isClassElement(decl))) continue
        if (this.isLocal(target)) this.visitSymbol(target, module, `${path}.${exported.name}`, exported.name, pkg, memberInherited, false, true)
      }
    }
  }

  private getMemberName(member: ts.ClassElement | ts.TypeElement): string | undefined {
    const { ts } = this
    if (ts.isConstructorDeclaration(member)) return 'constructor'
    if (ts.isCallSignatureDeclaration(member)) return '()'
    if (ts.isConstructSignatureDeclaration(member)) return 'new()'
    if (ts.isIndexSignatureDeclaration(member)) {
      return `[${member.parameters.map(param => param.type ? this.print(param.type) : 'any').join(', ')}]`
    }
    const name = member.name
    if (!name || ts.isPrivateIdentifier(name)) return
    if (ts.isIdentifier(name) || ts.isNumericLiteral(name)) return name.text
    if (ts.isStringLiteralLike(name)) return formatPropertyName(name.text)
    if (ts.isComputedPropertyName(name)) return `[${this.symbolKeyName(name.expression) ?? this.normalize(name.expression.getText())}]`
  }

  /**
   * The name of the static property of a class that holds the unique symbol of a computed key,
   * such as `Context.services` for `[symbols.services]` where `symbols.services` has the type
   * `typeof Context.services`; `undefined` for other keys, such as `Symbol.iterator`.
   */
  private symbolKeyName(expr: ts.Expression) {
    const { ts } = this
    const type = this.checker.getTypeAtLocation(expr)
    if (!(type.flags & ts.TypeFlags.UniqueESSymbol)) return
    const decl = type.symbol?.valueDeclaration
    if (!decl || !ts.isPropertyDeclaration(decl) || !ts.isIdentifier(decl.name) || !this.hasModifier(decl, ts.ModifierFlags.Static)) return
    if (this.hasModifier(decl, ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return
    const owner = decl.parent
    if (!ts.isClassDeclaration(owner) || !owner.name) return
    return `${owner.name.text}.${decl.name.text}`
  }

  private getRawMemberName(member: ts.ClassElement | ts.TypeElement): string | undefined {
    const { ts } = this
    const name = member.name
    if (!name || ts.isPrivateIdentifier(name)) return
    if (ts.isIdentifier(name) || ts.isNumericLiteral(name) || ts.isStringLiteralLike(name)) return name.text
  }

  private shouldExpandHeritage(baseType: ts.Type, expr: ts.ExpressionWithTypeArguments): boolean {
    const { ts } = this
    const sym = baseType.aliasSymbol ?? baseType.symbol
    if (sym && this.isLocal(sym)) return true
    const isMapped = !!(baseType.flags & ts.TypeFlags.Object)
      && !!((baseType as ts.ObjectType).objectFlags & ts.ObjectFlags.Mapped)
    if (!isMapped) return false
    // Expand mapped utility types (`Pick`, `Omit`, `Partial`, `Required`, `Readonly`, `Record`, etc.)
    // when they operate on local workspace types.
    const props = this.checker.getPropertiesOfType(baseType)
    if (props.some(prop => prop.declarations?.some(decl => this.isLocal({ declarations: [decl] } as ts.Symbol)))) {
      return true
    }
    return !!expr.typeArguments?.some(arg => this.typeNodeMentionsLocal(arg))
  }

  private typeNodeMentionsLocal(node: ts.TypeNode): boolean {
    let found = false
    const visit = (child: ts.Node) => {
      if (found) return
      if (this.ts.isTypeReferenceNode(child)) {
        const sym = this.checker.getSymbolAtLocation(child.typeName)
        if (sym && this.isLocal(this.resolveAlias(sym))) {
          found = true
          return
        }
      }
      this.ts.forEachChild(child, visit)
    }
    visit(node)
    return found
  }

  private collectEnumMembers(entry: ApiEntry, decl: ts.EnumDeclaration, inherited: Inherited) {
    const members: { decl: ts.EnumMember; member: Omit<ApiEnumMember, 'doc'> }[] = []
    for (const member of decl.members) {
      const { stability, deprecated } = this.getStatus([member], inherited)
      if (stability === 'internal') continue
      const name = this.enumMemberName(member)
      const value = member.initializer && this.print(member.initializer)
      const hidden = this.hasTag(member, 'hidden')
      if (entry.stability !== 'internal') this.enumMemberIds.set(member, `${entry.id}.${name}`)
      members.push({ decl: member, member: { name, ...(value ? { value } : {}), stability, ...(deprecated ? { deprecated } : {}), ...(hidden ? { hidden } : {}) } })
    }
    this.enumMembers.set(entry.id, members)
  }

  private enumMemberName(member: ts.EnumMember) {
    const { ts } = this
    return ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name) || ts.isNumericLiteral(member.name)
      ? member.name.text
      : this.print(member.name)
  }

  /** The names of the members of an enum that are tagged `@hidden` while stable and not deprecated. */
  private hiddenStableMembers(decl: ts.EnumDeclaration, inherited: Inherited) {
    return decl.members.filter((member) => {
      const { stability, deprecated } = this.getStatus([member], inherited)
      return stability === 'stable' && !deprecated && this.hasTag(member, 'hidden')
    }).map(member => this.enumMemberName(member))
  }

  private visitMembers(
    decls: Declaration[],
    module: string,
    path: string,
    ownerName: string,
    pkg: WorkspacePackage,
    inherited: Inherited,
  ) {
    const { ts } = this
    const groups = new Map<string, Declaration[]>()
    const push = (key: string, decl: Declaration) => {
      let group = groups.get(key)
      if (!group) groups.set(key, group = [])
      group.push(decl)
    }
    const classDecl = decls.find((decl): decl is ts.ClassDeclaration => ts.isClassDeclaration(decl))
    for (const decl of decls) {
      let members: readonly (ts.ClassElement | ts.TypeElement)[]
      if (ts.isClassDeclaration(decl)) members = decl.members
      else if (ts.isInterfaceDeclaration(decl)) members = decl.members
      else continue
      for (const member of members) {
        if (ts.isClassStaticBlockDeclaration(member) || ts.isSemicolonClassElement(member)) continue
        if (this.hasModifier(member, ts.ModifierFlags.Private)) continue
        const name = this.getMemberName(member)
        if (name === undefined) continue
        const separator = this.hasModifier(member, ts.ModifierFlags.Static) ? '.' : '#'
        push(separator + name, member)
        if (ts.isConstructorDeclaration(member)) {
          for (const param of member.parameters) {
            if (!ts.isParameterPropertyDeclaration(param, member)) continue
            if (this.hasModifier(param, ts.ModifierFlags.Private) || !ts.isIdentifier(param.name)) continue
            push('#' + param.name.text, param)
          }
        }
      }
    }
    for (const [key, group] of groups) {
      this.visitMember(group, module, path + key, key.slice(1), ownerName, pkg, classDecl, key.startsWith('.'), inherited)
    }

    // Expand inherited members of local interfaces and mapped utility types (`Pick`, `Omit`, `Record`, etc.).
    for (const decl of decls) {
      if (!ts.isInterfaceDeclaration(decl) || !decl.heritageClauses) continue
      for (const clause of decl.heritageClauses) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
        for (const expr of clause.types) {
          const maps = this.eventMapsIn(expr)
          if (maps.length) this.eventHosts.set(`${module}:${path}`, [...this.eventHosts.get(`${module}:${path}`) ?? [], ...maps])
          const baseType = this.checker.getTypeAtLocation(expr)
          if (!this.shouldExpandHeritage(baseType, expr)) continue
          for (const prop of this.checker.getPropertiesOfType(baseType)) {
            if (prop.name.startsWith('__@')) continue
            const formatted = formatPropertyName(prop.name)
            const key = '#' + formatted
            if (groups.has(key) || this.entries.has(`${module}:${path}${key}`)) continue
            this.visitInheritedMember(prop, expr, module, path + key, formatted, inherited)
          }
        }
      }
    }
  }

  private visitInheritedMember(
    prop: ts.Symbol,
    expr: ts.ExpressionWithTypeArguments,
    module: string,
    path: string,
    name: string,
    inherited: Inherited,
  ) {
    const { ts } = this
    const propDecls = (prop.declarations ?? []) as Declaration[]
    if (propDecls.some(decl => this.hasModifier(decl, ts.ModifierFlags.Private))) return
    const overloads = propDecls.filter(decl => !decl.body)
    const publicDecls = overloads.length ? overloads : propDecls
    const isMethod = publicDecls.some(decl => ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl))
    const kind: ApiKind = isMethod ? 'method' : 'property'
    const propType = this.checker.getTypeOfSymbolAtLocation(prop, expr)
    const optional = (prop.flags & ts.SymbolFlags.Optional) ? '?' : ''
    let signature: string
    let methodOverloads: Overload[] | undefined
    if (isMethod) {
      const prefix = publicDecls[0] ? this.getModifierPrefix(publicDecls[0]) : ''
      const callSigs = propType.getCallSignatures()
      methodOverloads = callSigs.length
        ? this.groupOverloads(callSigs.map(sig => ({
            signature: prefix + name + optional + this.signatureToString(sig),
            decl: sig.declaration,
          })))
        : this.getOverloads(propDecls, text => prefix + name + optional + text)
      signature = methodOverloads.map(overload => overload.signature).join('\n')
    } else {
      const getter = propDecls.find(decl => ts.isGetAccessorDeclaration(decl))
      const setter = propDecls.find(decl => ts.isSetAccessorDeclaration(decl))
      const readonly = !!getter && !setter
      const prefix = publicDecls[0] ? this.getModifierPrefix(publicDecls[0], readonly) : ''
      signature = `${prefix}${name}${optional}: ${this.typeToString(propType)}`
    }
    const status = this.getStatus(publicDecls, inherited, methodOverloads)
    const primary = publicDecls[0] ?? expr
    // The member is contributed by the interface declaration whose `extends` clause contains `expr`,
    // which therefore determines the declaring package, while `primary` determines the location.
    const augmented = this.docs && this.isAugmentation(expr)
    const entry = this.add({ module, path, name, kind, ...status, signature, inherited: true, ...(augmented ? { augmented } : {}) }, primary, undefined, undefined, this.docSource(publicDecls, methodOverloads), expr)
    if (entry && this.docs) this.origins.set(entry.id, prop)
  }

  private getMemberKind(decl: ts.Declaration): ApiKind {
    const { ts } = this
    if (ts.isConstructorDeclaration(decl)) return 'constructor'
    if (ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) return 'method'
    if (ts.isCallSignatureDeclaration(decl) || ts.isConstructSignatureDeclaration(decl) || ts.isIndexSignatureDeclaration(decl)) return 'signature'
    return 'property'
  }

  private getModifierPrefix(decl: ts.Declaration, readonly = false) {
    const { ModifierFlags } = this.ts
    const words: string[] = []
    if (this.hasModifier(decl, ModifierFlags.Protected)) words.push('protected')
    if (this.hasModifier(decl, ModifierFlags.Abstract)) words.push('abstract')
    if (readonly || this.hasModifier(decl, ModifierFlags.Readonly)) words.push('readonly')
    return words.map(word => word + ' ').join('')
  }

  private visitMember(
    group: Declaration[],
    module: string,
    path: string,
    name: string,
    ownerName: string,
    pkg: WorkspacePackage,
    classDecl: ts.ClassDeclaration | undefined,
    isStatic: boolean,
    inherited: Inherited,
  ) {
    const { ts } = this
    const kind = this.getMemberKind(group[0])
    const sameKind = group.filter(decl => this.getMemberKind(decl) === kind)
    // The implementation of an overloaded method is not part of the API.
    const overloads = sameKind.filter(decl => !decl.body)
    const publicDecls = overloads.length ? overloads : sameKind
    let signature: string
    let memberOverloads: Overload[] | undefined
    let primary: ts.Declaration = publicDecls[0]
    if (kind === 'method' || kind === 'constructor') {
      const optional = sameKind.some(decl => (decl as ts.MethodDeclaration).questionToken) ? '?' : ''
      const prefix = this.getModifierPrefix(sameKind[0])
      memberOverloads = this.getOverloads(sameKind, text => prefix + name + optional + text)
      signature = memberOverloads.map(overload => overload.signature).join('\n')
    } else if (kind === 'signature') {
      memberOverloads = this.groupOverloads(sameKind.map(decl => ({ signature: this.print(decl), decl })))
      signature = memberOverloads.map(overload => overload.signature).join('\n')
    } else {
      const getter = sameKind.find(decl => ts.isGetAccessorDeclaration(decl))
      const setter = sameKind.find(decl => ts.isSetAccessorDeclaration(decl))
      primary = getter ?? sameKind[0]
      const readonly = !!getter && !setter
      const decl = sameKind[0] as ts.PropertyDeclaration
      const symbol = this.checker.getSymbolAtLocation(decl.name)
      const type = symbol
        ? this.checker.getTypeOfSymbolAtLocation(symbol, decl)
        : this.checker.getTypeAtLocation(decl)
      const optional = sameKind.some(decl => (decl as ts.PropertyDeclaration).questionToken) ? '?' : ''
      signature = `${this.getModifierPrefix(decl, readonly)}${name}${optional}: ${this.ownSymbolType(type, decl) ?? this.typeToString(type)}`
    }
    const status = this.getStatus(publicDecls, inherited, memberOverloads)
    const { stability } = status

    const isClassMember = publicDecls.some(decl => decl.parent && (ts.isClassDeclaration(decl.parent) || ts.isConstructorDeclaration(decl.parent)))
    const isRuntimeSurface = !!classDecl || ownerName === 'Context'
    const rawName = this.getRawMemberName(primary as ts.ClassElement | ts.TypeElement)
    const isOverride = !!(classDecl && this.isOverrideMember(classDecl, primary, rawName, isStatic))
    const isProtocol = publicDecls.every(decl => this.isProtocolMember(decl, name))
    const docRequired = stability !== 'internal'
      && isRuntimeSurface
      && (kind === 'method' || kind === 'property')
      && !isOverride
      && !isProtocol

    const symbolKeyed = publicDecls.every(decl => this.hasSymbolKey(decl))
    // A member tagged `@internal` directly, rather than through an internal class, must carry an underscore prefix.
    const underscoreRequired = isClassMember
      && stability === 'internal'
      && inherited.stability !== 'internal'
      && !symbolKeyed
      && (kind === 'method' || kind === 'property')

    const jsdoc = this.extractJsDocMeta(publicDecls, {
      kind,
      name,
      required: docRequired,
      underscoreRequired,
      symbolKeyed,
      container: inherited,
    })
    const mutableArrayParams = (kind === 'method' || kind === 'constructor' || kind === 'signature')
      ? this.findMutableArrayParams(publicDecls, sameKind, classDecl)
      : []
    const redundantPublic = sameKind.some(decl => this.hasRedundantPublic(decl))
    const augmented = this.docs && sameKind.every(decl => this.isAugmentation(decl))
    const entry = this.add({
      module,
      path,
      name,
      kind,
      ...status,
      ...(augmented ? { augmented } : {}),
      signature,
      ...(jsdoc ? { jsdoc } : {}),
      ...(mutableArrayParams.length ? { mutableArrayParams } : {}),
      ...(redundantPublic ? { redundantPublic: true } : {}),
    }, primary, pkg, publicDecls, this.docSource([primary, ...publicDecls], memberOverloads))
    this.registerDeclEntry(entry, sameKind, publicDecls, inherited)
  }

  private extractPackageNameFromSpecifier(specifier: string): string | undefined {
    if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return undefined
    if (specifier.startsWith('@')) {
      const parts = specifier.split('/')
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined
    }
    return specifier.split('/')[0]
  }

  private extractPackageNameFromFile(fileName: string): string | undefined {
    const wsPkg = this.findPackageForFile(fileName)
    if (wsPkg) return wsPkg.name
    const normalized = resolve(fileName).split(sep).join('/')
    const idx = normalized.lastIndexOf('/node_modules/')
    if (idx < 0) return undefined
    const rest = normalized.slice(idx + 14)
    return this.extractPackageNameFromSpecifier(rest)
  }

  private getImportPackageForSymbol(symbol: ts.Symbol, declaringPkg: WorkspacePackage): string | undefined {
    const { ts } = this
    for (const decl of symbol.declarations ?? []) {
      if (!this.isInPackage(decl, declaringPkg)) continue
      let current: ts.Node | undefined = decl
      while (current && !ts.isImportDeclaration(current) && !ts.isSourceFile(current)) {
        current = current.parent
      }
      if (current && ts.isImportDeclaration(current) && ts.isStringLiteral(current.moduleSpecifier)) {
        return this.extractPackageNameFromSpecifier(current.moduleSpecifier.text)
      }
    }
    return undefined
  }

  private getFileExportedDecls(sourceFile: ts.SourceFile): Set<ts.Declaration> {
    let set = this.fileExportedDecls.get(sourceFile)
    if (set) return set
    set = new Set()
    this.fileExportedDecls.set(sourceFile, set)
    const moduleSymbol = this.checker.getSymbolAtLocation(sourceFile)
    if (!moduleSymbol) return set
    for (const exported of this.checker.getExportsOfModule(moduleSymbol)) {
      const target = this.resolveAlias(exported)
      for (const decl of target.declarations ?? []) set.add(decl)
    }
    return set
  }

  private isExportedFromSourceFile(decl: ts.Declaration): boolean {
    const { ts } = this
    const sf = decl.getSourceFile()
    let current: ts.Declaration = decl
    while (ts.isModuleBlock(current.parent) && ts.isModuleDeclaration(current.parent.parent)) {
      if (!(ts.getCombinedModifierFlags(current) & ts.ModifierFlags.Export)) return false
      current = current.parent.parent
      while (ts.isModuleDeclaration(current.parent)) {
        current = current.parent
      }
    }
    if (ts.isSourceFile(current.parent)) {
      return this.getFileExportedDecls(sf).has(current)
    }
    return false
  }

  private isInternalDeclaration(decl: ts.Declaration): boolean {
    const { ts } = this
    if (this.declToEntry.get(decl)?.entry.stability === 'internal') return true
    let current: ts.Node | undefined = decl
    while (current && !ts.isSourceFile(current)) {
      if (this.hasInternalTag(current)) return true
      current = current.parent
    }
    return false
  }

  private getPrivateTypeAliasDecls(
    symbol: ts.Symbol,
    pkg: WorkspacePackage,
    exported: Set<ts.Declaration>,
  ): ts.TypeAliasDeclaration[] | undefined {
    const { ts } = this
    const symDecls = symbol.declarations
    if (!symDecls?.length) return undefined
    if (symDecls.some(d => exported.has(d))) return undefined
    if (!symDecls.every(d => ts.isTypeAliasDeclaration(d) && this.isInPackage(d, pkg) && !this.isAmbientModuleMember(d))) {
      return undefined
    }
    const aliasDecls = symDecls as ts.TypeAliasDeclaration[]
    if (aliasDecls.some(d => this.isInternalDeclaration(d) || this.isExportedFromSourceFile(d))) {
      return undefined
    }
    return aliasDecls
  }

  private isRecursiveTypeAlias(target: ts.Symbol, pkg: WorkspacePackage, exported: Set<ts.Declaration>): boolean {
    const cached = this.recursiveTypeAliases.get(target)
    if (cached !== undefined) return cached
    const { ts } = this
    const visited = new Set<ts.Symbol>()
    const visit = (current: ts.Symbol): boolean => {
      const aliasDecls = this.getPrivateTypeAliasDecls(current, pkg, exported)
      if (!aliasDecls) return false
      let found = false
      const scan = (node: ts.Node | undefined) => {
        if (!node || found) return
        let ref: ts.Symbol | undefined
        if (ts.isTypeReferenceNode(node)) {
          ref = this.checker.getSymbolAtLocation(node.typeName)
        } else if (ts.isExpressionWithTypeArguments(node)) {
          ref = this.checker.getSymbolAtLocation(node.expression)
        } else if (ts.isTypeQueryNode(node)) {
          ref = this.checker.getSymbolAtLocation(node.exprName)
        }
        if (ref) {
          const resolved = this.resolveAlias(ref)
          if (resolved === target) {
            found = true
            return
          }
          if (!visited.has(resolved)) {
            visited.add(resolved)
            if (visit(resolved)) {
              found = true
              return
            }
          }
        }
        ts.forEachChild(node, scan)
      }
      for (const decl of aliasDecls) {
        for (const tp of decl.typeParameters ?? []) scan(tp)
        scan(decl.type)
      }
      return found
    }
    const result = visit(target)
    this.recursiveTypeAliases.set(target, result)
    return result
  }

  private analyzeSignatureReferences(decls: Declaration[], pkg: WorkspacePackage): {
    forgottenExports: string[]
    undeclaredTypeDependencies: string[]
  } {
    const { ts } = this
    const exported = this.exportedDecls.get(pkg)
    const missing = new Set<string>()
    const undeclaredDeps = new Set<string>()

    for (const decl of decls) {
      const declaringPkg = this.findPackageForFile(decl.getSourceFile().fileName)
      const checkDeps = Boolean(declaringPkg && !declaringPkg.private)
      const declaredDeps = checkDeps ? new Set(declaringPkg!.dependencies ?? []) : undefined
      const visitedTypes = new Set<ts.Type>()
      const visitedAliases = new Set<ts.Symbol>()

      const checkForgotten = (symbol: ts.Symbol | undefined) => {
        if (!symbol || !exported) return
        const resolved = this.resolveAlias(symbol)
        if (resolved.flags & (ts.SymbolFlags.TypeParameter | ts.SymbolFlags.FunctionScopedVariable | ts.SymbolFlags.BlockScopedVariable)) {
          return
        }
        const symDecls = resolved.declarations
        if (!symDecls?.length) return
        const ownDecls = symDecls.filter(d => this.isInPackage(d, pkg) && !this.isAmbientModuleMember(d))
        if (!ownDecls.length) return
        if (symDecls.some(d => exported.has(d))) return
        // Ignore anonymous literals and declarations local to a function body.
        const isTopOrNs = ownDecls.some((d) => {
          const parent = d.parent
          return ts.isSourceFile(parent) || ts.isModuleBlock(parent)
        })
        if (!isTopOrNs) return
        if (!resolved.name || resolved.name.startsWith('__')) return
        const aliasDecls = this.getPrivateTypeAliasDecls(resolved, pkg, exported)
        if (aliasDecls && !this.isRecursiveTypeAlias(resolved, pkg, exported)) {
          if (visitedAliases.has(resolved)) return
          visitedAliases.add(resolved)
          for (const aliasDecl of aliasDecls) {
            for (const tp of aliasDecl.typeParameters ?? []) visitTypeNode(tp)
            visitTypeNode(aliasDecl.type)
          }
          return
        }
        missing.add(resolved.name)
      }

      const checkDependency = (symbol: ts.Symbol | undefined) => {
        if (!symbol || !declaringPkg || !declaredDeps) return
        const importedPkg = this.getImportPackageForSymbol(symbol, declaringPkg)
        if (importedPkg) {
          if (importedPkg === declaringPkg.name || BUILTIN_TYPE_PACKAGES.has(importedPkg)) return
          if (!declaredDeps.has(importedPkg)) {
            undeclaredDeps.add(importedPkg)
            return
          }
          // When importing a runtime package whose types come from `@types/<x>`,
          // ensure `@types/<x>` is also declared in the package manifest.
          const resolved = this.resolveAlias(symbol)
          const symDecls = resolved.declarations ?? []
          const typesPkgs = new Set<string>()
          let allTypes = symDecls.length > 0
          for (const d of symDecls) {
            const depPkg = this.extractPackageNameFromFile(d.getSourceFile().fileName)
            if (depPkg && depPkg.startsWith('@types/') && !BUILTIN_TYPE_PACKAGES.has(depPkg)) {
              typesPkgs.add(depPkg)
            } else {
              allTypes = false
              break
            }
          }
          if (allTypes) {
            for (const typesPkg of typesPkgs) {
              if (!declaredDeps.has(typesPkg)) undeclaredDeps.add(typesPkg)
            }
          }
          return
        }

        const resolved = this.resolveAlias(symbol)
        if (resolved.flags & (ts.SymbolFlags.TypeParameter | ts.SymbolFlags.FunctionScopedVariable | ts.SymbolFlags.BlockScopedVariable)) {
          return
        }
        const symDecls = resolved.declarations
        if (!symDecls?.length) return
        const primaryDecls = symDecls.filter(d => !this.isAmbientModuleMember(d))
        const targetDecls = primaryDecls.length ? primaryDecls : symDecls
        const candidateDeps = new Set<string>()
        for (const d of targetDecls) {
          const sf = d.getSourceFile()
          const depPkg = this.extractPackageNameFromFile(sf.fileName)
          if (!depPkg) {
            // Local file outside packages or global ambient script.
            return
          }
          if (depPkg === declaringPkg.name || BUILTIN_TYPE_PACKAGES.has(depPkg) || declaredDeps.has(depPkg)) {
            return
          }
          if (!ts.isExternalModule(sf) && !this.isAmbientModuleMember(d)) {
            // Ambient global script declaration (e.g. lib/global type).
            return
          }
          candidateDeps.add(depPkg)
        }
        for (const depPkg of candidateDeps) undeclaredDeps.add(depPkg)
      }

      const checkSymbol = (symbol: ts.Symbol | undefined) => {
        checkForgotten(symbol)
        checkDependency(symbol)
      }

      const visitType = (type: ts.Type | undefined) => {
        if (!type || visitedTypes.has(type)) return
        visitedTypes.add(type)
        if (type.aliasSymbol) checkSymbol(type.aliasSymbol)
        if (type.symbol) checkSymbol(type.symbol)
        if (type.aliasTypeArguments) {
          for (const arg of type.aliasTypeArguments) visitType(arg)
        }
        if (type.isUnionOrIntersection()) {
          for (const part of type.types) visitType(part)
        }
        if (type.flags & ts.TypeFlags.Object) {
          const objType = type as ts.ObjectType
          if (objType.objectFlags & ts.ObjectFlags.Reference) {
            for (const arg of this.checker.getTypeArguments(objType as ts.TypeReference)) visitType(arg)
          }
        }
      }

      const visitTypeNode = (node: ts.Node | undefined) => {
        if (!node) return
        if (ts.isTypeReferenceNode(node)) {
          checkSymbol(this.checker.getSymbolAtLocation(node.typeName))
        } else if (ts.isExpressionWithTypeArguments(node)) {
          checkSymbol(this.checker.getSymbolAtLocation(node.expression))
        } else if (ts.isTypeQueryNode(node)) {
          checkSymbol(this.checker.getSymbolAtLocation(node.exprName))
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
          if (declaringPkg && declaredDeps) {
            const importedPkg = this.extractPackageNameFromSpecifier(node.argument.literal.text)
            if (importedPkg && importedPkg !== declaringPkg.name && !BUILTIN_TYPE_PACKAGES.has(importedPkg) && !declaredDeps.has(importedPkg)) {
              undeclaredDeps.add(importedPkg)
            }
          }
        }
        ts.forEachChild(node, visitTypeNode)
      }

      if (ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl)) {
        for (const tp of decl.typeParameters ?? []) visitTypeNode(tp)
        for (const clause of decl.heritageClauses ?? []) visitTypeNode(clause)
      } else if (ts.isTypeAliasDeclaration(decl)) {
        for (const tp of decl.typeParameters ?? []) visitTypeNode(tp)
        visitTypeNode(decl.type)
      } else if (ts.isFunctionLike(decl)) {
        for (const tp of decl.typeParameters ?? []) visitTypeNode(tp)
        for (const param of decl.parameters) {
          if (param.type) visitTypeNode(param.type)
          else visitType(this.checker.getTypeAtLocation(param))
        }
        if (decl.type) {
          visitTypeNode(decl.type)
        } else {
          const sig = this.checker.getSignatureFromDeclaration(decl)
          if (sig) visitType(this.checker.getReturnTypeOfSignature(sig))
        }
      } else if (ts.isPropertyDeclaration(decl) || ts.isPropertySignature(decl) || ts.isParameter(decl)) {
        if (decl.type) visitTypeNode(decl.type)
        else visitType(this.checker.getTypeAtLocation(decl))
      } else if (ts.isGetAccessorDeclaration(decl)) {
        if (decl.type) visitTypeNode(decl.type)
        else {
          const sig = this.checker.getSignatureFromDeclaration(decl)
          if (sig) visitType(this.checker.getReturnTypeOfSignature(sig))
        }
      } else if (ts.isVariableDeclaration(decl)) {
        if (decl.type) visitTypeNode(decl.type)
        else visitType(this.checker.getTypeAtLocation(decl.name))
      } else if (ts.isExportAssignment(decl)) {
        visitType(this.checker.getTypeAtLocation(decl.expression))
      }
    }

    return {
      forgottenExports: [...missing].sort(),
      undeclaredTypeDependencies: [...undeclaredDeps].sort(),
    }
  }

  private hasInternalTag(node: ts.Node): boolean {
    const { ts } = this
    if (ts.getJSDocTags(node).some(tag => tag.tagName.text === 'internal')) return true
    const target = this.getJsDocTarget(node)
    return target !== node && ts.getJSDocTags(target).some(tag => tag.tagName.text === 'internal')
  }

  private resolveInternalDecl(decl: ts.Declaration): { target: string; targetPkg: WorkspacePackage } | undefined {
    const { ts } = this
    const targetPkg = this.findPackageForFile(decl.getSourceFile().fileName)
    if (!targetPkg) return undefined
    const info = this.declToEntry.get(decl)
    if (info) {
      return info.entry.stability === 'internal' ? { target: info.entry.id, targetPkg } : undefined
    }
    if (ts.isEnumMember(decl) && ts.isEnumDeclaration(decl.parent)) {
      const parentInfo = this.declToEntry.get(decl.parent)
      if (parentInfo && (parentInfo.entry.stability === 'internal' || this.hasInternalTag(decl))) {
        const memberName = ts.isIdentifier(decl.name) || ts.isStringLiteralLike(decl.name) || ts.isNumericLiteral(decl.name)
          ? decl.name.text
          : this.print(decl.name)
        return { target: `${parentInfo.entry.id}.${memberName}`, targetPkg }
      }
      return undefined
    }
    if (
      ts.isPropertySignature(decl) || ts.isMethodSignature(decl)
      || ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl)
      || ts.isMethodDeclaration(decl) || ts.isGetAccessorDeclaration(decl) || ts.isSetAccessorDeclaration(decl)
    ) {
      const ownInternal = this.hasInternalTag(decl)
      let current: ts.Node | undefined = decl.parent
      while (current) {
        const ownerInfo = this.declToEntry.get(current as ts.Declaration)
        if (ownerInfo) {
          if (ownerInfo.entry.stability !== 'internal' && !ownInternal) return undefined
          const name = this.getMemberName(decl as ts.ClassElement | ts.TypeElement)
            ?? (decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteralLike(decl.name) || ts.isNumericLiteral(decl.name)) ? decl.name.text : undefined)
          const target = !name
            ? ownerInfo.entry.id
            : `${ownerInfo.entry.id}${ownerInfo.entry.kind === 'variable' ? '.' : '#'}${name}`
          return { target, targetPkg }
        }
        if (ts.isClassDeclaration(current) || ts.isFunctionLike(current) || ts.isSourceFile(current)) break
        current = current.parent
      }
    }
    return undefined
  }

  private resolveInternalSymbol(symbol: ts.Symbol | undefined): { target: string; targetPkg: WorkspacePackage } | undefined {
    if (!symbol) return undefined
    const resolved = this.resolveAlias(symbol)
    for (const decl of resolved.declarations ?? []) {
      const hit = this.resolveInternalDecl(decl)
      if (hit) return hit
    }
    return undefined
  }

  private resolveInternalProperty(type: ts.Type | undefined, propName: string): { target: string; targetPkg: WorkspacePackage } | undefined {
    if (!type) return undefined
    const types = type.isUnion() ? type.types : [type]
    for (const part of types) {
      const hit = this.resolveInternalSymbol(part.getProperty(propName))
      if (hit) return hit
    }
    return undefined
  }

  findInternalAccesses(packages: WorkspacePackage[]): InternalAccess[] {
    const { ts } = this
    const sorted = [...packages].sort((a, b) => b.dir.length - a.dir.length)
    const findPackage = (fileName: string) => {
      for (const pkg of sorted) {
        if (this.isInPackageFile(fileName, pkg)) return pkg
      }
    }

    const result: InternalAccess[] = []
    const seen = new Set<string>()
    for (const sourceFile of this.program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue
      const sourcePkg = findPackage(sourceFile.fileName)
      if (!sourcePkg) continue

      const record = (node: ts.Node, kind: 'private' | 'internal', target: string, targetPkg: WorkspacePackage) => {
        if (targetPkg === sourcePkg) return
        const loc = this.location(node)
        const key = `${loc.file}\0${loc.line}\0${target}`
        if (seen.has(key)) return
        seen.add(key)
        result.push({
          kind,
          target,
          sourcePackage: sourcePkg.name,
          targetPackage: targetPkg.name,
          ...loc,
        })
      }

      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDoc(node)) return

        if (ts.isNewExpression(node)) {
          let classHit: { target: string; targetPkg: WorkspacePackage } | undefined
          if (ts.isIdentifier(node.expression)) {
            classHit = this.resolveInternalSymbol(this.checker.getSymbolAtLocation(node.expression))
          } else if (ts.isPropertyAccessExpression(node.expression)) {
            classHit = this.resolveInternalSymbol(this.checker.getSymbolAtLocation(node.expression.name))
          }
          if (classHit) {
            record(node.expression, 'internal', classHit.target, classHit.targetPkg)
          } else {
            const sig = this.checker.getResolvedSignature(node)
            const sigHit = sig?.declaration ? this.resolveInternalDecl(sig.declaration) : undefined
            if (sigHit) record(node.expression, 'internal', sigHit.target, sigHit.targetPkg)
            if (ts.isPropertyAccessExpression(node.expression)) visit(node.expression.expression)
            else if (!ts.isIdentifier(node.expression)) visit(node.expression)
          }
          for (const typeArg of node.typeArguments ?? []) visit(typeArg)
          for (const arg of node.arguments ?? []) visit(arg)
          return
        }

        if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
          const callee = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression
          const sig = this.checker.getResolvedSignature(node)
          const sigHit = sig?.declaration ? this.resolveInternalDecl(sig.declaration) : undefined
          if (sigHit) record(callee, 'internal', sigHit.target, sigHit.targetPkg)
          ts.forEachChild(node, visit)
          return
        }

        if (ts.isQualifiedName(node)) {
          const hit = this.resolveInternalSymbol(this.checker.getSymbolAtLocation(node.right))
          if (hit) {
            record(node.right, 'internal', hit.target, hit.targetPkg)
            return
          }
          visit(node.left)
          return
        }

        if (ts.isPropertyAccessExpression(node)) {
          const nameHit = this.resolveInternalSymbol(this.checker.getSymbolAtLocation(node.name))
          if (nameHit) record(node.name, 'internal', nameHit.target, nameHit.targetPkg)
          if (nameHit && (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression))) {
            const exprNode = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
            const exprHit = this.resolveInternalSymbol(this.checker.getSymbolAtLocation(exprNode))
            if (exprHit && (nameHit.target.startsWith(`${exprHit.target}.`) || nameHit.target.startsWith(`${exprHit.target}#`))) {
              if (ts.isPropertyAccessExpression(node.expression)) visit(node.expression.expression)
              return
            }
          }
          visit(node.expression)
          return
        }

        if (ts.isElementAccessExpression(node)) {
          if (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) {
            const propName = node.argumentExpression.text
            const objType = this.checker.getTypeAtLocation(node.expression)
            const types = objType.isUnion() ? objType.types : [objType]
            let foundPrivate = false
            for (const type of types) {
              const prop = type.getProperty(propName)
              const decl = prop?.declarations?.find(d => this.hasModifier(d, ts.ModifierFlags.Private))
              if (!decl) continue
              const targetPkg = findPackage(decl.getSourceFile().fileName)
              if (!targetPkg || targetPkg === sourcePkg) continue
              let target = `${targetPkg.name}:${propName}`
              if (ts.isClassDeclaration(decl.parent) && decl.parent.name) {
                const sep = this.hasModifier(decl, ts.ModifierFlags.Static) ? '.' : '#'
                target = `${targetPkg.name}:${decl.parent.name.text}${sep}${propName}`
              } else if (ts.isConstructorDeclaration(decl.parent) && ts.isClassDeclaration(decl.parent.parent) && decl.parent.parent.name) {
                target = `${targetPkg.name}:${decl.parent.parent.name.text}#${propName}`
              }
              record(node, 'private', target, targetPkg)
              foundPrivate = true
              break
            }
            if (!foundPrivate) {
              const hit = this.resolveInternalProperty(objType, propName)
              if (hit) record(node, 'internal', hit.target, hit.targetPkg)
            }
          }
          visit(node.expression)
          visit(node.argumentExpression)
          return
        }

        if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
          const nameNode = node.propertyName ?? node.name
          const propName = ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) || ts.isNumericLiteral(nameNode)
            ? nameNode.text
            : undefined
          if (propName) {
            const hit = this.resolveInternalProperty(this.checker.getTypeAtLocation(node.parent), propName)
            if (hit) record(nameNode, 'internal', hit.target, hit.targetPkg)
          }
          ts.forEachChild(node, visit)
          return
        }

        if (
          (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node))
          && ts.isObjectLiteralExpression(node.parent)
        ) {
          const propName = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) || ts.isNumericLiteral(node.name)
            ? node.name.text
            : undefined
          if (propName) {
            const hit = this.resolveInternalProperty(this.checker.getContextualType(node.parent), propName)
            if (hit) record(node.name, 'internal', hit.target, hit.targetPkg)
          }
          if (ts.isShorthandPropertyAssignment(node)) {
            const valueHit = this.resolveInternalSymbol(this.checker.getShorthandAssignmentValueSymbol(node))
            if (valueHit) record(node.name, 'internal', valueHit.target, valueHit.targetPkg)
          }
          ts.forEachChild(node, visit)
          return
        }

        if (ts.isIdentifier(node)) {
          if (!this.isNonUsageIdentifier(node)) {
            const hit = this.resolveInternalSymbol(this.checker.getSymbolAtLocation(node))
            if (hit) record(node, 'internal', hit.target, hit.targetPkg)
          }
          return
        }

        ts.forEachChild(node, visit)
      }

      visit(sourceFile)
    }

    return result.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.target.localeCompare(b.target))
  }

  private isDeprecatedScope(node: ts.Node): boolean {
    const { ts } = this
    const isDeclLike = ts.isClassDeclaration(node)
      || ts.isClassExpression(node)
      || ts.isInterfaceDeclaration(node)
      || ts.isTypeAliasDeclaration(node)
      || ts.isEnumDeclaration(node)
      || ts.isEnumMember(node)
      || ts.isModuleDeclaration(node)
      || ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
      || ts.isMethodSignature(node)
      || ts.isConstructorDeclaration(node)
      || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node)
      || ts.isCallSignatureDeclaration(node)
      || ts.isConstructSignatureDeclaration(node)
      || ts.isPropertyDeclaration(node)
      || ts.isPropertySignature(node)
      || ts.isPropertyAssignment(node)
      || ts.isShorthandPropertyAssignment(node)
      || ts.isVariableStatement(node)
      || ts.isVariableDeclaration(node)
      || ts.isParameter(node)
    if (!isDeclLike) return false
    if (this.hasDeprecatedTag(node)) return true
    const info = this.declToEntry.get(node as ts.Declaration)
    return Boolean(info?.allDeprecated)
  }

  private resolveDeprecatedDecl(decl: ts.Declaration, checkOverloadDirectly: boolean): { target: string; targetPkg: WorkspacePackage } | undefined {
    const { ts } = this
    const targetPkg = this.findPackageForFile(decl.getSourceFile().fileName)
    if (!targetPkg) return undefined
    const info = this.declToEntry.get(decl)
    if (info) {
      if (info.allDeprecated) return { target: info.entry.id, targetPkg }
      if (checkOverloadDirectly && info.partialDeprecated && this.hasDeprecatedTag(decl)) {
        return { target: info.entry.id, targetPkg }
      }
      return undefined
    }
    if (ts.isEnumMember(decl) && ts.isEnumDeclaration(decl.parent)) {
      const parentInfo = this.declToEntry.get(decl.parent)
      if (parentInfo && parentInfo.entry.stability !== 'internal' && (parentInfo.allDeprecated || this.hasDeprecatedTag(decl))) {
        const memberName = ts.isIdentifier(decl.name) || ts.isStringLiteralLike(decl.name) || ts.isNumericLiteral(decl.name)
          ? decl.name.text
          : this.print(decl.name)
        return { target: `${parentInfo.entry.id}.${memberName}`, targetPkg }
      }
      return undefined
    }
    if (
      (ts.isPropertySignature(decl) || ts.isMethodSignature(decl)
        || ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl)
        || ts.isMethodDeclaration(decl) || ts.isGetAccessorDeclaration(decl) || ts.isSetAccessorDeclaration(decl))
      && this.hasDeprecatedTag(decl)
    ) {
      let current: ts.Node | undefined = decl.parent
      while (current) {
        const ownerInfo = this.declToEntry.get(current as ts.Declaration)
        if (ownerInfo) {
          if (ownerInfo.entry.stability === 'internal') return undefined
          const name = this.getMemberName(decl as ts.ClassElement | ts.TypeElement)
            ?? (decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteralLike(decl.name) || ts.isNumericLiteral(decl.name)) ? decl.name.text : undefined)
          const target = !name
            ? ownerInfo.entry.id
            : `${ownerInfo.entry.id}${ownerInfo.entry.kind === 'variable' ? '.' : '#'}${name}`
          return { target, targetPkg }
        }
        if (ts.isClassDeclaration(current) || ts.isFunctionLike(current) || ts.isSourceFile(current)) break
        current = current.parent
      }
    }
    return undefined
  }

  private resolveDeprecatedSymbol(symbol: ts.Symbol | undefined): { target: string; targetPkg: WorkspacePackage } | undefined {
    if (!symbol) return undefined
    const resolved = this.resolveAlias(symbol)
    for (const decl of resolved.declarations ?? []) {
      const hit = this.resolveDeprecatedDecl(decl, false)
      if (hit) return hit
    }
    return undefined
  }

  private resolveDeprecatedProperty(type: ts.Type | undefined, propName: string): { target: string; targetPkg: WorkspacePackage } | undefined {
    if (!type) return undefined
    const types = type.isUnion() ? type.types : [type]
    for (const part of types) {
      const hit = this.resolveDeprecatedSymbol(part.getProperty(propName))
      if (hit) return hit
    }
    return undefined
  }

  private isNonUsageIdentifier(node: ts.Identifier): boolean {
    const { ts } = this
    const parent = node.parent
    if (!parent) return true
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
    if (ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent)
      || ts.isExportSpecifier(parent) || ts.isNamespaceExport(parent) || ts.isImportEqualsDeclaration(parent)) {
      return true
    }
    if (ts.isExportAssignment(parent) && parent.expression === node) return true
    if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent) || ts.isMetaProperty(parent)) return true
    if (ts.isPropertyAssignment(parent) && parent.name === node) return true
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return true
    if (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) return true
    if (
      (ts.isVariableDeclaration(parent)
        || ts.isFunctionDeclaration(parent)
        || ts.isFunctionExpression(parent)
        || ts.isClassDeclaration(parent)
        || ts.isClassExpression(parent)
        || ts.isInterfaceDeclaration(parent)
        || ts.isTypeAliasDeclaration(parent)
        || ts.isEnumDeclaration(parent)
        || ts.isEnumMember(parent)
        || ts.isModuleDeclaration(parent)
        || ts.isTypeParameterDeclaration(parent)
        || ts.isParameter(parent)
        || ts.isPropertyDeclaration(parent)
        || ts.isPropertySignature(parent)
        || ts.isMethodDeclaration(parent)
        || ts.isMethodSignature(parent)
        || ts.isGetAccessorDeclaration(parent)
        || ts.isSetAccessorDeclaration(parent))
      && parent.name === node
    ) {
      return true
    }
    return false
  }

  findDeprecatedUsages(packages: WorkspacePackage[]): DeprecatedUsage[] {
    const { ts } = this
    const sorted = [...packages].sort((a, b) => b.dir.length - a.dir.length)
    const findPackage = (fileName: string) => {
      for (const pkg of sorted) {
        if (this.isInPackageFile(fileName, pkg)) return pkg
      }
    }

    const result: DeprecatedUsage[] = []
    const seen = new Set<string>()
    for (const sourceFile of this.program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue
      const sourcePkg = findPackage(sourceFile.fileName)
      if (!sourcePkg) continue

      const record = (node: ts.Node, hit: { target: string; targetPkg: WorkspacePackage }) => {
        if (hit.targetPkg === sourcePkg) return
        const loc = this.location(node)
        const key = `${loc.file}\0${loc.line}\0${hit.target}`
        if (seen.has(key)) return
        seen.add(key)
        result.push({
          target: hit.target,
          sourcePackage: sourcePkg.name,
          ...loc,
        })
      }

      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDoc(node)) return
        if (this.isDeprecatedScope(node)) return

        if (ts.isNewExpression(node)) {
          let classHit: { target: string; targetPkg: WorkspacePackage } | undefined
          if (ts.isIdentifier(node.expression)) {
            classHit = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.expression))
          } else if (ts.isPropertyAccessExpression(node.expression)) {
            classHit = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.expression.name))
          }
          if (classHit) {
            record(node.expression, classHit)
          } else {
            const sig = this.checker.getResolvedSignature(node)
            const sigHit = sig?.declaration ? this.resolveDeprecatedDecl(sig.declaration, true) : undefined
            if (sigHit) record(node.expression, sigHit)
            if (ts.isPropertyAccessExpression(node.expression)) visit(node.expression.expression)
            else if (!ts.isIdentifier(node.expression)) visit(node.expression)
          }
          for (const typeArg of node.typeArguments ?? []) visit(typeArg)
          for (const arg of node.arguments ?? []) visit(arg)
          return
        }

        if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
          const callee = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression
          const sig = this.checker.getResolvedSignature(node)
          const sigHit = sig?.declaration ? this.resolveDeprecatedDecl(sig.declaration, true) : undefined
          if (sigHit) record(callee, sigHit)
          ts.forEachChild(node, visit)
          return
        }

        if (ts.isQualifiedName(node)) {
          const hit = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.right))
          if (hit) {
            record(node.right, hit)
            return
          }
          visit(node.left)
          return
        }

        if (ts.isPropertyAccessExpression(node)) {
          const nameHit = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.name))
          if (nameHit) record(node.name, nameHit)
          if (nameHit && (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression))) {
            const exprNode = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
            const exprHit = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(exprNode))
            if (exprHit && (nameHit.target.startsWith(`${exprHit.target}.`) || nameHit.target.startsWith(`${exprHit.target}#`))) {
              if (ts.isPropertyAccessExpression(node.expression)) visit(node.expression.expression)
              return
            }
          }
          visit(node.expression)
          return
        }

        if (ts.isElementAccessExpression(node)) {
          if (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) {
            const objType = this.checker.getTypeAtLocation(node.expression)
            const hit = this.resolveDeprecatedProperty(objType, node.argumentExpression.text)
            if (hit) record(node, hit)
          }
          visit(node.expression)
          visit(node.argumentExpression)
          return
        }

        if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
          const nameNode = node.propertyName ?? node.name
          const propName = ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) || ts.isNumericLiteral(nameNode)
            ? nameNode.text
            : undefined
          if (propName) {
            const hit = this.resolveDeprecatedProperty(this.checker.getTypeAtLocation(node.parent), propName)
            if (hit) record(nameNode, hit)
          }
          ts.forEachChild(node, visit)
          return
        }

        if (
          (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node))
          && ts.isObjectLiteralExpression(node.parent)
        ) {
          const propName = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) || ts.isNumericLiteral(node.name)
            ? node.name.text
            : undefined
          if (propName) {
            const hit = this.resolveDeprecatedProperty(this.checker.getContextualType(node.parent), propName)
            if (hit) record(node.name, hit)
          }
          if (ts.isShorthandPropertyAssignment(node)) {
            const valueHit = this.resolveDeprecatedSymbol(this.checker.getShorthandAssignmentValueSymbol(node))
            if (valueHit) record(node.name, valueHit)
          }
          ts.forEachChild(node, visit)
          return
        }

        if (ts.isIdentifier(node)) {
          if (!this.isNonUsageIdentifier(node)) {
            const hit = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node))
            if (hit) record(node, hit)
          }
          return
        }

        ts.forEachChild(node, visit)
      }

      visit(sourceFile)
    }

    return result.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.target.localeCompare(b.target))
  }

  findDirectives(packages: WorkspacePackage[]): Directive[] {
    const { ts } = this
    const sorted = [...packages].sort((a, b) => b.dir.length - a.dir.length)
    const findPackage = (fileName: string) => {
      for (const pkg of sorted) {
        if (this.isInPackageFile(fileName, pkg)) return pkg
      }
    }

    const result: Directive[] = []
    for (const sourceFile of this.program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue
      if (!findPackage(sourceFile.fileName)) continue

      const text = sourceFile.text
      const relFile = relative(this.root, sourceFile.fileName).split(sep).join('/')
      const commentsByPos = new Map<number, ts.CommentRange>()
      const tokenStarts: number[] = []

      const collectComments = (ranges: ts.CommentRange[] | undefined) => {
        if (!ranges) return
        for (const range of ranges) {
          if (range.kind === ts.SyntaxKind.SingleLineCommentTrivia && !commentsByPos.has(range.pos)) {
            commentsByPos.set(range.pos, range)
          }
        }
      }

      const walk = (node: ts.Node) => {
        if (ts.isJSDoc(node)) return
        if (node.kind === ts.SyntaxKind.EndOfFileToken) {
          collectComments(ts.getLeadingCommentRanges(text, node.pos))
          return
        }
        if (node.kind === ts.SyntaxKind.SyntaxList || node.getChildCount(sourceFile) > 0) {
          for (const child of node.getChildren(sourceFile)) walk(child)
          return
        }
        collectComments(ts.getLeadingCommentRanges(text, node.pos))
        collectComments(ts.getTrailingCommentRanges(text, node.end))
        const start = node.getStart(sourceFile)
        if (start < node.end) tokenStarts.push(start)
      }

      walk(sourceFile)
      if (!commentsByPos.size) continue

      const comments = [...commentsByPos.values()].sort((a, b) => a.pos - b.pos)
      for (const comment of comments) {
        const rawComment = text.slice(comment.pos, comment.end)
        const prefixMatch = DIRECTIVE_PREFIX_RE.exec(rawComment)
        if (!prefixMatch) continue
        const body = prefixMatch[1].trim()
        const line = sourceFile.getLineAndCharacterOfPosition(comment.pos).line + 1

        let lo = 0
        let hi = tokenStarts.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (tokenStarts[mid] < comment.end) lo = mid + 1
          else hi = mid
        }
        const targetLine = lo < tokenStarts.length
          ? sourceFile.getLineAndCharacterOfPosition(tokenStarts[lo]).line + 1
          : undefined

        const bodyMatch = DIRECTIVE_BODY_RE.exec(body)
        if (!bodyMatch) {
          result.push({
            file: relFile,
            line,
            ...(targetLine !== undefined ? { targetLine } : {}),
            raw: body,
          })
          continue
        }
        const kind = bodyMatch[1] as 'allow' | 'expect'
        const rules = bodyMatch[2].split(',').map(part => part.trim())
        if (!rules.length || rules.some(rule => !rule)) {
          result.push({
            file: relFile,
            line,
            ...(targetLine !== undefined ? { targetLine } : {}),
            raw: body,
          })
          continue
        }
        result.push({
          file: relFile,
          line,
          ...(targetLine !== undefined ? { targetLine } : {}),
          kind,
          rules,
        })
      }
    }

    return result.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  }

  /** Whether a node is in a module augmentation: a `declare module '<specifier>'` block of a module file. */
  private isAugmentation(node: ts.Node): boolean {
    if (!this.ts.isExternalModule(node.getSourceFile())) return false
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (this.ts.isModuleDeclaration(parent) && this.ts.isStringLiteral(parent.name)) return true
    }
    return false
  }

  private isAmbientModuleMember(decl: ts.Declaration): boolean {
    let node: ts.Node | undefined = decl.parent
    while (node) {
      if (this.ts.isModuleDeclaration(node) && this.ts.isStringLiteral(node.name)) return true
      node = node.parent
    }
    return false
  }

  private isInPackageFile(fileName: string, pkg: WorkspacePackage): boolean {
    const rel = relative(pkg.dir, resolve(fileName))
    return !!rel && !rel.startsWith('..') && !rel.startsWith(`node_modules${sep}`) && rel !== 'node_modules'
  }
}

function getCompilerOptions(typescript: TypeScript, root: string, packages: WorkspacePackage[]): ts.CompilerOptions {
  const configFile = typescript.findConfigFile(root, typescript.sys.fileExists)
  let options: ts.CompilerOptions = {}
  if (configFile && !relative(root, configFile).startsWith('..')) {
    const { config } = typescript.readConfigFile(configFile, typescript.sys.readFile)
    options = typescript.parseJsonConfigFileContent(config, typescript.sys, root).options
  }
  // Workspace packages are resolved to their sources, so that a module augmentation
  // such as `declare module 'cordis'` merges into the declarations being cataloged.
  const paths: ts.MapLike<string[]> = {}
  for (const pkg of packages) {
    for (const entry of pkg.entries) paths[entry.module] = [entry.file]
  }
  return {
    ...options,
    paths: { ...paths, ...options.paths },
    pathsBasePath: (options as any).pathsBasePath ?? root,
    noEmit: true,
    declaration: false,
    emitDeclarationOnly: false,
    composite: false,
    incremental: false,
    tsBuildInfoFile: undefined,
  } as ts.CompilerOptions
}

/** Extract the catalog of the API of a workspace, including private packages. */
export function extract(options: ExtractOptions): Catalog {
  const root = resolve(options.root)
  const typescript = options.typescript ?? loadTypeScript(root)
  const packages = getWorkspacePackages(typescript, root, { includePrivate: true })
  const rootNames = packages.flatMap(pkg => pkg.entries.map(entry => entry.file))
  const program = typescript.createProgram(rootNames, getCompilerOptions(typescript, root, packages))
  const extractor = new Extractor(typescript, root, program, options.docs)
  const entries = extractor.run(packages)
  const internalAccesses = extractor.findInternalAccesses(packages)
  const deprecatedUsages = extractor.findDeprecatedUsages(packages)
  const directives = extractor.findDirectives(packages)
  return {
    schemaVersion: SCHEMA_VERSION,
    typescript: typescript.version,
    entries,
    ...(internalAccesses.length ? { internalAccesses } : {}),
    ...(deprecatedUsages.length ? { deprecatedUsages } : {}),
    ...(directives.length ? { directives } : {}),
  }
}
