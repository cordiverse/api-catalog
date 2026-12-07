import { relative, resolve, sep } from 'node:path'
import type * as ts from 'typescript'
import { type ApiEntry, type ApiKind, type Catalog, type DeprecatedUsage, type Directive, type JsDocMeta, type PrivateAccess, SCHEMA_VERSION, type Stability } from './types.ts'
import { getWorkspacePackages, loadTypeScript, type TypeScript, type WorkspacePackage } from './workspace.ts'

/** Options of {@link extract}. */
export interface ExtractOptions {
  /** The path of the workspace root. */
  root: string
  /** The TypeScript module. Defaults to the one installed in the workspace. */
  typescript?: TypeScript
}

type Declaration = ts.Declaration & { body?: ts.Node }

interface DeclEntryInfo {
  entry: ApiEntry
  allDeprecated: boolean
  partialDeprecated: boolean
}

const STABILITY_TAGS = ['internal', 'deprecated', 'experimental'] as const
const MODIFIER_TAGS = new Set(['experimental', 'internal'])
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
  private visited = new Set<ts.Declaration>()
  private formatFlags: ts.TypeFormatFlags
  private packagesByDepth: WorkspacePackage[] = []

  constructor(private ts: TypeScript, private root: string, private program: ts.Program) {
    this.checker = program.getTypeChecker()
    this.printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })
    this.formatFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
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
          if (!internal) this.recordExportedSymbol(pkgExports, symbol)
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
      this.visitSymbol(symbol, best.module, entryName, entryName, best.pkg, best.internal ? 'internal' : undefined, isDefaultOnly)
    }

    for (const { module, targetName, decl, symbol, internal } of defaultAliases) {
      const tag = internal ? 'internal' : this.getStabilityTag((symbol.declarations ?? []) as Declaration[])
      const stability = tag ?? 'stable'
      this.add({
        module,
        path: 'default',
        name: 'default',
        kind: 'variable',
        stability,
        tag,
        signature: `export default ${targetName}`,
        defaultOnly: true,
      }, decl)
    }

    for (const [id, { decls, pkg }] of this.entryMeta) {
      const entry = this.entries.get(id)
      if (!entry || entry.stability === 'internal' || entry.inherited) continue
      const forgotten = this.findForgottenExports(decls, pkg)
      if (forgotten.length) entry.forgottenExports = forgotten
    }

    return [...this.entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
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
        if (this.isLocal(target)) this.recordExportedSymbol(set, target, seen)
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

  private getStabilityTag(decls: ts.Node[]): Exclude<Stability, 'stable'> | undefined {
    const names = new Set(decls.flatMap(decl => this.ts.getJSDocTags(decl).map(tag => tag.tagName.text)))
    return STABILITY_TAGS.find(name => names.has(name))
  }

  private hasModifier(decl: ts.Node, flag: ts.ModifierFlags) {
    return !!(this.ts.getCombinedModifierFlags(decl as ts.Declaration) & flag)
  }

  private keepModifiers(decl: ts.HasModifiers) {
    const { SyntaxKind } = this.ts
    const dropped = new Set([SyntaxKind.ExportKeyword, SyntaxKind.DefaultKeyword, SyntaxKind.DeclareKeyword])
    return decl.modifiers?.filter((m): m is ts.Modifier => this.ts.isModifier(m) && !dropped.has(m.kind))
  }

  private getHeader(decl: ts.Declaration): string | undefined {
    const { factory } = this.ts
    const sourceFile = decl.getSourceFile()
    if (this.ts.isClassDeclaration(decl)) {
      const { name, typeParameters, heritageClauses } = decl
      return this.print(factory.updateClassDeclaration(decl, this.keepModifiers(decl), name, typeParameters, heritageClauses, []), sourceFile)
    } else if (this.ts.isInterfaceDeclaration(decl)) {
      const { name, typeParameters, heritageClauses } = decl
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
      return `${keyword} ${decl.name.getText()}: ${this.formatVariableType(type, sourceFile)}`
    } else if (this.ts.isExportAssignment(decl)) {
      const type = this.checker.getTypeAtLocation(decl.expression)
      return `declare const _default: ${this.formatVariableType(type, sourceFile)}\nexport default _default`
    }
  }

  private formatVariableType(type: ts.Type, sourceFile: ts.SourceFile): string {
    const node = this.checker.typeToTypeNode(
      type,
      undefined,
      this.formatFlags | this.ts.TypeFormatFlags.MultilineObjectLiterals,
    )
    if (!node) return this.checker.typeToString(type, undefined, this.formatFlags)
    return this.printer.printNode(this.ts.EmitHint.Unspecified, node, sourceFile)
      .replace(/^( +)/gm, spaces => ' '.repeat(Math.ceil(spaces.length / 2)))
  }

  /** Signatures of the public overloads, excluding the implementation. */
  private getSignatures(decls: Declaration[]) {
    const overloads = decls.filter(decl => !decl.body)
    const result = (overloads.length ? overloads : decls).map((decl) => {
      const signature = this.checker.getSignatureFromDeclaration(decl as ts.SignatureDeclaration)
      return signature ? this.checker.signatureToString(signature, undefined, this.formatFlags) : this.print(decl)
    })
    return [...new Set(result)]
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

  private extractJsDocMeta(
    decls: Declaration[],
    required: boolean,
    isEvent = false,
    privateRequired = false,
  ): JsDocMeta | undefined {
    const { ts } = this
    const meta: JsDocMeta = {}
    if (required) meta.required = true
    if (privateRequired) meta.privateRequired = true

    if (required) {
      meta.documented = decls.length > 0 && this.declHasValidDoc(decls[0])
    }

    const invalidModifierTags = new Set<string>()
    const typedTags = new Set<string>()
    let eventMode: string | undefined

    for (const decl of decls) {
      for (const tag of ts.getJSDocTags(this.getJsDocTarget(decl))) {
        const tagName = tag.tagName.text
        if (MODIFIER_TAGS.has(tagName) && this.commentText(tag.comment).length > 0) {
          invalidModifierTags.add(tagName)
        }
        if ((ts.isJSDocParameterTag(tag) || ts.isJSDocReturnTag(tag)) && tag.typeExpression) {
          typedTags.add(`@${tagName}`)
        }
        if (isEvent && tagName === 'mode' && eventMode === undefined) {
          eventMode = this.commentText(tag.comment)
        }
      }
    }

    if (invalidModifierTags.size) meta.invalidModifierTags = [...invalidModifierTags].sort()
    if (typedTags.size) meta.typedTags = [...typedTags].sort()

    if (isEvent) {
      meta.isEvent = true
      if (eventMode !== undefined) meta.eventMode = eventMode
      const sigDecl = decls.find(decl => ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl)) as ts.SignatureDeclaration | undefined
      const sig = sigDecl ? this.checker.getSignatureFromDeclaration(sigDecl) : undefined
      if (sig) {
        const last = sig.parameters.at(-1)
        if (last?.name === 'next') meta.eventHasNext = true
      } else {
        const propDecl = decls[0]
        const propType = this.checker.getTypeAtLocation(propDecl)
        const callSig = propType.getCallSignatures()[0]
        if (callSig?.parameters.at(-1)?.name === 'next') meta.eventHasNext = true
      }
    }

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

  private isDirectArrayMutation(id: ts.Identifier): boolean {
    const { ts } = this
    let ref: ts.Node = id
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
    return false
  }

  private isParamMutatedInBody(param: ts.ParameterDeclaration, body: ts.Node): boolean {
    const { ts } = this
    if (!ts.isIdentifier(param.name)) return false
    const paramSymbol = this.checker.getSymbolAtLocation(param.name)
    if (!paramSymbol) return false
    let mutated = false
    const visit = (node: ts.Node) => {
      if (mutated) return
      if (ts.isIdentifier(node) && !this.isNonUsageIdentifier(node)) {
        if (this.checker.getSymbolAtLocation(node) === paramSymbol && this.isDirectArrayMutation(node)) {
          mutated = true
          return
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(body)
    return mutated
  }

  private findMutableArrayParams(publicDecls: Declaration[], allDecls: Declaration[] = publicDecls): string[] {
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
        if (impl?.body && implParam && !implParam.dotDotDotToken && this.isParamMutatedInBody(implParam, impl.body)) {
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
    inherited?: Stability,
  ) {
    if (!entry) return
    const allDeprecated = entry.stability !== 'internal' && (
      inherited === 'deprecated'
      || (publicDecls.length > 1
        ? publicDecls.every(decl => this.hasDeprecatedTag(decl))
        : entry.stability === 'deprecated')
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
    entry: Omit<ApiEntry, 'id' | 'file' | 'line'>,
    primary: ts.Node,
    pkg?: WorkspacePackage,
    decls?: Declaration[],
  ): ApiEntry | undefined {
    const id = `${entry.module}:${entry.path}`
    if (this.entries.has(id)) return
    const ownerPkg = this.findPackageForFile(primary.getSourceFile().fileName)
    const declaringPackage = ownerPkg && ownerPkg.name !== entry.module && !entry.module.startsWith(`${ownerPkg.name}/`)
      ? ownerPkg.name
      : undefined
    const fullEntry: ApiEntry = {
      id,
      ...entry,
      ...(declaringPackage ? { package: declaringPackage } : {}),
      ...(ownerPkg?.private ? { private: true } : {}),
      signature: this.relativize(entry.signature),
      ...this.location(primary),
    }
    this.entries.set(id, fullEntry)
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
    inherited?: Stability,
    defaultOnly = false,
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
    // A bare augmentation header adds nothing to the signature of its container.
    let headers = [...new Set(others.map(decl => this.getHeader(decl)!).filter(Boolean))].sort()
    if (headers.length > 1) headers = headers.filter(header => !/^interface [\w$]+$/.test(header))
    const fnName = symbol.name === 'default'
      ? (functions[0] as ts.FunctionDeclaration | undefined)?.name?.text ?? ''
      : symbol.name
    const fnPrefix = defaultOnly && path === 'default'
      ? `export default function${fnName ? ' ' + fnName : ''}`
      : `function ${fnName}`
    const signature = [
      ...functions.length ? this.getSignatures(functions).map(text => `${fnPrefix}${text}`) : [],
      ...headers,
    ].join('\n')
    const primary = kind === 'class'
      ? decls.find(decl => this.ts.isClassDeclaration(decl))!
      : kind === 'variable'
        ? decls.find(decl => this.ts.isVariableDeclaration(decl) || this.ts.isExportAssignment(decl))!
        : kind === 'enum'
          ? decls.find(decl => this.ts.isEnumDeclaration(decl))!
          : decls[0]
    const tag = this.getStabilityTag(decls)
    const stability = tag ?? inherited ?? 'stable'
    const docRequired = stability !== 'internal' && (kind === 'class' || kind === 'function' || kind === 'variable' || kind === 'enum')
    const docDecls = kind === 'class'
      ? [primary]
      : kind === 'function'
        ? (overloads.length ? overloads : functions)
        : [primary]
    const jsdoc = this.extractJsDocMeta(docDecls, docRequired)
    const mutableArrayParams = this.findMutableArrayParams(decls, functions)
    const entry = this.add({
      module,
      path,
      name,
      kind,
      stability,
      tag,
      signature,
      ...(defaultOnly ? { defaultOnly: true } : {}),
      ...(jsdoc ? { jsdoc } : {}),
      ...(mutableArrayParams.length ? { mutableArrayParams } : {}),
    }, primary, pkg, decls)
    const publicCallDecls = overloads.length ? overloads : functions
    this.registerDeclEntry(entry, (symbol.declarations ?? []) as Declaration[], publicCallDecls.length ? publicCallDecls : decls, inherited)

    const memberInherited = stability === 'stable' ? undefined : stability
    this.visitMembers(decls, module, path, name, pkg, memberInherited)
    if (symbol.flags & (this.ts.SymbolFlags.ValueModule | this.ts.SymbolFlags.NamespaceModule)) {
      for (const exported of this.checker.getExportsOfModule(symbol)) {
        const target = this.resolveAlias(exported)
        // Static class members also appear in `getExportsOfModule` for class+namespace merges;
        // `visitMembers` already handles them (including excluding `private` members).
        if (target.declarations?.every(decl => this.ts.isClassElement(decl))) continue
        if (this.isLocal(target)) this.visitSymbol(target, module, `${path}.${exported.name}`, exported.name, pkg, memberInherited)
      }
    }
  }

  private formatPropertyName(name: string): string {
    return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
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
    if (ts.isStringLiteralLike(name)) return this.formatPropertyName(name.text)
    if (ts.isComputedPropertyName(name)) return `[${this.normalize(name.expression.getText())}]`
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

  private visitMembers(
    decls: Declaration[],
    module: string,
    path: string,
    ownerName: string,
    pkg: WorkspacePackage,
    inherited?: Stability,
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
          const baseType = this.checker.getTypeAtLocation(expr)
          if (!this.shouldExpandHeritage(baseType, expr)) continue
          for (const prop of this.checker.getPropertiesOfType(baseType)) {
            if (prop.name.startsWith('__@')) continue
            const formatted = this.formatPropertyName(prop.name)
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
    inherited?: Stability,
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
    if (isMethod) {
      const prefix = publicDecls[0] ? this.getModifierPrefix(publicDecls[0]) : ''
      const callSigs = propType.getCallSignatures()
      const rendered = callSigs.length
        ? [...new Set(callSigs.map(sig => prefix + name + optional + this.checker.signatureToString(sig, undefined, this.formatFlags)))]
        : this.getSignatures(propDecls).map(text => prefix + name + optional + text)
      signature = rendered.join('\n')
    } else {
      const getter = propDecls.find(decl => ts.isGetAccessorDeclaration(decl))
      const setter = propDecls.find(decl => ts.isSetAccessorDeclaration(decl))
      const readonly = !!getter && !setter
      const prefix = publicDecls[0] ? this.getModifierPrefix(publicDecls[0], readonly) : ''
      signature = `${prefix}${name}${optional}: ${this.checker.typeToString(propType, undefined, this.formatFlags)}`
    }
    const tag = publicDecls.length ? this.getStabilityTag(publicDecls) : undefined
    const stability = tag ?? inherited ?? 'stable'
    const primary = publicDecls[0] ?? expr
    this.add({ module, path, name, kind, stability, tag, signature, inherited: true }, primary)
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
    inherited?: Stability,
  ) {
    const { ts } = this
    const kind = this.getMemberKind(group[0])
    const sameKind = group.filter(decl => this.getMemberKind(decl) === kind)
    // The implementation of an overloaded method is not part of the API.
    const overloads = sameKind.filter(decl => !decl.body)
    const publicDecls = overloads.length ? overloads : sameKind
    let signature: string
    let primary: ts.Declaration = publicDecls[0]
    if (kind === 'method' || kind === 'constructor') {
      const optional = sameKind.some(decl => (decl as ts.MethodDeclaration).questionToken) ? '?' : ''
      const prefix = this.getModifierPrefix(sameKind[0])
      signature = this.getSignatures(sameKind).map(text => prefix + name + optional + text).join('\n')
    } else if (kind === 'signature') {
      signature = [...new Set(sameKind.map(decl => this.print(decl)))].join('\n')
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
      signature = `${this.getModifierPrefix(decl, readonly)}${name}${optional}: ${this.checker.typeToString(type, undefined, this.formatFlags)}`
    }
    const tag = this.getStabilityTag(publicDecls)
    const stability = tag ?? inherited ?? 'stable'

    const isEvent = ownerName === 'Events' && (kind === 'method' || kind === 'property')
    const isClassMember = publicDecls.some(decl => decl.parent && (ts.isClassDeclaration(decl.parent) || ts.isConstructorDeclaration(decl.parent)))
    const isRuntimeSurface = !!classDecl || ownerName === 'Context' || ownerName === 'Events'
    const rawName = this.getRawMemberName(primary as ts.ClassElement | ts.TypeElement)
    const isOverride = !!(classDecl && this.isOverrideMember(classDecl, primary, rawName, isStatic))
    const isProtocol = publicDecls.every(decl => this.isProtocolMember(decl, name))
    const docRequired = stability !== 'internal'
      && isRuntimeSurface
      && (kind === 'method' || kind === 'property')
      && !isOverride
      && !isProtocol

    const privateRequired = isClassMember
      && inherited !== 'internal'
      && name.startsWith('_')
      && (kind === 'method' || kind === 'property')

    const jsdoc = this.extractJsDocMeta(publicDecls, docRequired, isEvent, privateRequired)
    const mutableArrayParams = (kind === 'method' || kind === 'constructor' || kind === 'signature')
      ? this.findMutableArrayParams(publicDecls, sameKind)
      : []
    const redundantPublic = sameKind.some(decl => this.hasRedundantPublic(decl))
    const entry = this.add({
      module,
      path,
      name,
      kind,
      stability,
      tag,
      signature,
      ...(jsdoc ? { jsdoc } : {}),
      ...(mutableArrayParams.length ? { mutableArrayParams } : {}),
      ...(redundantPublic ? { redundantPublic: true } : {}),
    }, primary, pkg, publicDecls)
    this.registerDeclEntry(entry, sameKind, publicDecls, inherited)
  }

  private findForgottenExports(decls: Declaration[], pkg: WorkspacePackage): string[] {
    const { ts } = this
    const exported = this.exportedDecls.get(pkg)
    if (!exported) return []
    const missing = new Set<string>()
    const visitedTypes = new Set<ts.Type>()

    const checkSymbol = (symbol: ts.Symbol | undefined) => {
      if (!symbol) return
      const resolved = this.resolveAlias(symbol)
      if (resolved.flags & (ts.SymbolFlags.TypeParameter | ts.SymbolFlags.FunctionScopedVariable | ts.SymbolFlags.BlockScopedVariable)) {
        return
      }
      const symDecls = resolved.declarations
      if (!symDecls?.length) return
      const ownDecls = symDecls.filter(decl => this.isInPackage(decl, pkg) && !this.isAmbientModuleMember(decl))
      if (!ownDecls.length) return
      if (symDecls.some(decl => exported.has(decl))) return
      // Ignore anonymous literals and declarations local to a function body.
      const isTopOrNs = ownDecls.some((decl) => {
        const parent = decl.parent
        return ts.isSourceFile(parent) || ts.isModuleBlock(parent)
      })
      if (!isTopOrNs) return
      if (!resolved.name || resolved.name.startsWith('__')) return
      missing.add(resolved.name)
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
      }
      ts.forEachChild(node, visitTypeNode)
    }

    for (const decl of decls) {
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

    return [...missing].sort()
  }

  findPrivateAccesses(packages: WorkspacePackage[]): PrivateAccess[] {
    const { ts } = this
    const sorted = [...packages].sort((a, b) => b.dir.length - a.dir.length)
    const findPackage = (fileName: string) => {
      for (const pkg of sorted) {
        if (this.isInPackageFile(fileName, pkg)) return pkg
      }
    }

    const result: PrivateAccess[] = []
    for (const sourceFile of this.program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue
      const sourcePkg = findPackage(sourceFile.fileName)
      if (!sourcePkg) continue

      const visit = (node: ts.Node) => {
        if (
          ts.isElementAccessExpression(node)
          && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
        ) {
          const propName = node.argumentExpression.text
          const objType = this.checker.getTypeAtLocation(node.expression)
          const types = objType.isUnion() ? objType.types : [objType]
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
            result.push({
              target,
              sourcePackage: sourcePkg.name,
              targetPackage: targetPkg.name,
              ...this.location(node),
            })
            break
          }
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

  private resolveDeprecatedDecl(decl: ts.Declaration, checkOverloadDirectly: boolean): string | undefined {
    const { ts } = this
    if (!this.findPackageForFile(decl.getSourceFile().fileName)) return undefined
    const info = this.declToEntry.get(decl)
    if (info) {
      if (info.allDeprecated) return info.entry.id
      if (checkOverloadDirectly && info.partialDeprecated && this.hasDeprecatedTag(decl)) {
        return info.entry.id
      }
      return undefined
    }
    if (ts.isEnumMember(decl) && ts.isEnumDeclaration(decl.parent)) {
      const parentInfo = this.declToEntry.get(decl.parent)
      if (parentInfo && parentInfo.entry.stability !== 'internal' && (parentInfo.allDeprecated || this.hasDeprecatedTag(decl))) {
        const memberName = ts.isIdentifier(decl.name) || ts.isStringLiteralLike(decl.name) || ts.isNumericLiteral(decl.name)
          ? decl.name.text
          : this.print(decl.name)
        return `${parentInfo.entry.id}.${memberName}`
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
          if (!name) return ownerInfo.entry.id
          const sep = ownerInfo.entry.kind === 'variable' ? '.' : '#'
          return `${ownerInfo.entry.id}${sep}${name}`
        }
        if (ts.isClassDeclaration(current) || ts.isFunctionLike(current) || ts.isSourceFile(current)) break
        current = current.parent
      }
    }
    return undefined
  }

  private resolveDeprecatedSymbol(symbol: ts.Symbol | undefined): string | undefined {
    if (!symbol) return undefined
    const resolved = this.resolveAlias(symbol)
    for (const decl of resolved.declarations ?? []) {
      const target = this.resolveDeprecatedDecl(decl, false)
      if (target) return target
    }
    return undefined
  }

  private resolveDeprecatedProperty(type: ts.Type | undefined, propName: string): string | undefined {
    if (!type) return undefined
    const types = type.isUnion() ? type.types : [type]
    for (const part of types) {
      const target = this.resolveDeprecatedSymbol(part.getProperty(propName))
      if (target) return target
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

      const record = (node: ts.Node, target: string) => {
        const loc = this.location(node)
        const key = `${loc.file}\0${loc.line}\0${target}`
        if (seen.has(key)) return
        seen.add(key)
        result.push({
          target,
          sourcePackage: sourcePkg.name,
          ...loc,
        })
      }

      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDoc(node)) return
        if (this.isDeprecatedScope(node)) return

        if (ts.isNewExpression(node)) {
          let classTarget: string | undefined
          if (ts.isIdentifier(node.expression)) {
            classTarget = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.expression))
          } else if (ts.isPropertyAccessExpression(node.expression)) {
            classTarget = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.expression.name))
          }
          if (classTarget) {
            record(node.expression, classTarget)
          } else {
            const sig = this.checker.getResolvedSignature(node)
            const sigTarget = sig?.declaration ? this.resolveDeprecatedDecl(sig.declaration, true) : undefined
            if (sigTarget) record(node.expression, sigTarget)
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
          const sigTarget = sig?.declaration ? this.resolveDeprecatedDecl(sig.declaration, true) : undefined
          if (sigTarget) record(callee, sigTarget)
          ts.forEachChild(node, visit)
          return
        }

        if (ts.isQualifiedName(node)) {
          const target = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.right))
          if (target) {
            record(node.right, target)
            return
          }
          visit(node.left)
          return
        }

        if (ts.isPropertyAccessExpression(node)) {
          const nameTarget = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node.name))
          if (nameTarget) record(node.name, nameTarget)
          if (nameTarget && (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression))) {
            const exprNode = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
            const exprTarget = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(exprNode))
            if (exprTarget && (nameTarget.startsWith(`${exprTarget}.`) || nameTarget.startsWith(`${exprTarget}#`))) {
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
            const target = this.resolveDeprecatedProperty(objType, node.argumentExpression.text)
            if (target) record(node, target)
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
            const target = this.resolveDeprecatedProperty(this.checker.getTypeAtLocation(node.parent), propName)
            if (target) record(nameNode, target)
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
            const target = this.resolveDeprecatedProperty(this.checker.getContextualType(node.parent), propName)
            if (target) record(node.name, target)
          }
          if (ts.isShorthandPropertyAssignment(node)) {
            const valueTarget = this.resolveDeprecatedSymbol(this.checker.getShorthandAssignmentValueSymbol(node))
            if (valueTarget) record(node.name, valueTarget)
          }
          ts.forEachChild(node, visit)
          return
        }

        if (ts.isIdentifier(node)) {
          if (!this.isNonUsageIdentifier(node)) {
            const target = this.resolveDeprecatedSymbol(this.checker.getSymbolAtLocation(node))
            if (target) record(node, target)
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
  const extractor = new Extractor(typescript, root, program)
  const entries = extractor.run(packages)
  const privateAccesses = extractor.findPrivateAccesses(packages)
  const deprecatedUsages = extractor.findDeprecatedUsages(packages)
  const directives = extractor.findDirectives(packages)
  return {
    schemaVersion: SCHEMA_VERSION,
    typescript: typescript.version,
    entries,
    ...(privateAccesses.length ? { privateAccesses } : {}),
    ...(deprecatedUsages.length ? { deprecatedUsages } : {}),
    ...(directives.length ? { directives } : {}),
  }
}
