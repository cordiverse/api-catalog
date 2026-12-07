import { existsSync, globSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import type * as ts from 'typescript'

/** The TypeScript module that is used for the analysis. */
export type TypeScript = typeof ts

/**
 * Load TypeScript from the given workspace root, so that the signatures are
 * printed by the same compiler version that the workspace uses.
 */
export function loadTypeScript(root: string): TypeScript {
  const require = createRequire(join(root, 'package.json'))
  return require('typescript')
}

/** An entry point of a workspace package. */
export interface EntryPoint {
  /** The module specifier, such as `cordis` or `@cordisjs/loader/config`. */
  module: string
  /** The absolute path of the source file. */
  file: string
}

/** A package of a workspace. */
export interface WorkspacePackage {
  /** The package name. */
  name: string
  /** The absolute path of the package directory. */
  dir: string
  /** Whether the package is marked `"private": true` in its manifest. */
  private?: boolean
  /** Package names declared in `dependencies`, `peerDependencies` and `optionalDependencies`. */
  dependencies?: string[]
  /** The entry points declared by the package manifest. */
  entries: EntryPoint[]
}

/** Options of {@link getWorkspacePackages}. */
export interface WorkspaceOptions {
  /** Include packages marked `"private": true`. Defaults to `false`. */
  includePrivate?: boolean
}

/** Options of the `api-catalog` field in the root package manifest. */
export interface WorkspaceConfig {
  /** Glob patterns of package directories, which override `workspaces`. */
  workspaces?: string[]
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts']

function readJson(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function getWorkspacePatterns(manifest: any): string[] {
  const config: WorkspaceConfig = manifest['api-catalog'] ?? {}
  if (config.workspaces) return config.workspaces
  if (Array.isArray(manifest.workspaces)) return manifest.workspaces
  return manifest.workspaces?.packages ?? []
}

function resolveTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const conditions = value as Record<string, unknown>
  for (const key of ['types', 'import', 'default', 'require', 'node']) {
    if (key in conditions) {
      const target = resolveTarget(conditions[key])
      if (target) return target
    }
  }
}

function getExportTargets(manifest: any): [subpath: string, target: string][] {
  const { exports } = manifest
  if (exports === undefined) {
    const target = manifest.types ?? manifest.typings ?? manifest.main
    return target ? [['.', target]] : []
  }
  if (typeof exports === 'string' || Object.keys(exports).every(key => !key.startsWith('.'))) {
    const target = resolveTarget(exports)
    return target ? [['.', target]] : []
  }
  const result: [string, string][] = []
  for (const [subpath, value] of Object.entries(exports)) {
    // Wildcard subpaths cannot be enumerated, and `./package.json` is not code.
    if (subpath.includes('*') || subpath.endsWith('.json')) continue
    const target = resolveTarget(value)
    if (target) result.push([subpath, target])
  }
  return result
}

function getOutputMapping(typescript: TypeScript, dir: string) {
  const configFile = join(dir, 'tsconfig.json')
  if (!existsSync(configFile)) return
  const { config } = typescript.readConfigFile(configFile, typescript.sys.readFile)
  const parsed = typescript.parseJsonConfigFileContent(config, typescript.sys, dir)
  const { outDir, rootDir } = parsed.options
  if (!outDir) return
  return { outDir: resolve(dir, outDir), rootDir: resolve(dir, rootDir ?? '.') }
}

function toSourceFile(typescript: TypeScript, dir: string, target: string) {
  let file = resolve(dir, target)
  const mapping = getOutputMapping(typescript, dir)
  if (mapping) {
    const path = relative(mapping.outDir, file)
    if (!path.startsWith('..')) file = join(mapping.rootDir, path)
  }
  if (SOURCE_EXTENSIONS.some(ext => file.endsWith(ext)) && !file.endsWith('.d.ts') && existsSync(file)) return file
  const base = file.replace(/\.d\.[cm]?ts$|\.[cm]?[jt]sx?$/, '')
  for (const candidate of [base, join(base, 'index')]) {
    for (const ext of SOURCE_EXTENSIONS) {
      if (existsSync(candidate + ext)) return candidate + ext
    }
  }
}

/** Find the packages of a workspace and their entry points. */
export function getWorkspacePackages(typescript: TypeScript, root: string, options: WorkspaceOptions = {}): WorkspacePackage[] {
  const manifest = readJson(join(root, 'package.json'))
  const patterns = getWorkspacePatterns(manifest)
  const dirs = patterns.length
    ? globSync(patterns.map(pattern => join(pattern, 'package.json')), { cwd: root }).map(file => resolve(root, dirname(file)))
    : [root]
  const packages: WorkspacePackage[] = []
  for (const dir of [...new Set(dirs)].sort()) {
    const manifest = readJson(join(dir, 'package.json'))
    if (!manifest.name) continue
    if (manifest.private && !options.includePrivate) continue
    const entries: EntryPoint[] = []
    for (const [subpath, target] of getExportTargets(manifest)) {
      const file = toSourceFile(typescript, dir, target)
      if (!file) continue
      const module = subpath === '.' ? manifest.name : manifest.name + subpath.slice(1)
      entries.push({ module, file })
    }
    const deps = new Set<string>([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ])
    const dependencies = [...deps].sort()
    packages.push({
      name: manifest.name,
      dir,
      ...(manifest.private ? { private: true } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      entries,
    })
  }
  return packages
}
