import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll } from 'vitest'
import typescript from 'typescript'
import { type ApiEntry, type Catalog, extract } from '../src/index.ts'

const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'es2024',
    module: 'nodenext',
    moduleResolution: 'nodenext',
    strict: true,
    allowImportingTsExtensions: true,
    noEmit: true,
  },
})

/** Options of {@link catalog}. */
export interface CatalogFixtureOptions {
  /** Additional fields merged into each package's `package.json` (disables auto-wiring workspace dependencies for that package). */
  manifests?: Record<string, Record<string, unknown>>
  /** Additional files written relative to the temporary workspace root (such as `node_modules/...`). */
  extraFiles?: Record<string, string>
  /** Whether to extract the documentation of entries. */
  docs?: boolean
}

/**
 * Create a workspace whose packages are given as a map from package names
 * to the source files of the package, then extract its catalog.
 */
export function catalog(
  packages: Record<string, Record<string, string>>,
  options: CatalogFixtureOptions = {},
): Catalog {
  const root = mkdtempSync(join(tmpdir(), 'api-catalog-test-'))
  roots.push(root)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    'tsconfig.json': TSCONFIG,
    ...options.extraFiles,
  }
  const allNames = Object.keys(packages)
  for (const [name, sources] of Object.entries(packages)) {
    const dir = `packages/${name}`
    const custom = options.manifests?.[name]
    const defaultDeps = custom
      ? undefined
      : Object.fromEntries(allNames.filter(other => other !== name).map(other => [other, '*']))
    files[`${dir}/package.json`] = JSON.stringify({
      name,
      type: 'module',
      exports: { '.': { types: './lib/index.d.ts' } },
      ...(defaultDeps && Object.keys(defaultDeps).length ? { dependencies: defaultDeps } : {}),
      ...custom,
    })
    files[`${dir}/tsconfig.json`] = JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'lib' } })
    for (const [path, content] of Object.entries(sources)) files[`${dir}/src/${path}`] = content
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return extract({ root, typescript, docs: options.docs })
}

/** Get the entries of a catalog by identifier. */
export function entries(catalog: Catalog): Record<string, ApiEntry> {
  return Object.fromEntries(catalog.entries.map(entry => [entry.id, entry]))
}
