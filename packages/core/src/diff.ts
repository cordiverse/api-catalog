import type { ApiEntry, Catalog } from './types.ts'

/**
 * The nature of a change to an existing API entry:
 * - `stability`: the stability or the deprecation of the entry, including that of its overloads;
 * - `signature`: the signature of the entry, or whether it is exported only as the default export.
 */
export type ChangeNature = 'stability' | 'signature'

/** An API entry that exists in both catalogs and differs between them. */
export interface ModifiedEntry {
  /** The entry in the base catalog. */
  base: ApiEntry
  /** The entry in the head catalog. */
  head: ApiEntry
  /** The aspects in which the entry differs. */
  changes: ChangeNature[]
}

/** The differences between two catalogs. */
export interface CatalogDiff {
  /** Entries that exist only in the head catalog. */
  added: ApiEntry[]
  /** Entries that exist only in the base catalog. */
  removed: ApiEntry[]
  /** Entries whose stability, deprecation or signature differs. */
  modified: ModifiedEntry[]
}

/**
 * Remove the bare header `namespace` from a signature with other lines. The header marks a
 * declaration merged with a namespace, whose members are entries of their own.
 */
export function stripNamespaceHeader(signature: string) {
  const lines = signature.split('\n').filter(line => line !== 'namespace')
  return lines.length ? lines.join('\n') : signature
}

/**
 * Compare two catalogs. Changes that involve only internal entries are omitted, and
 * differences in locations or comments are not changes. Neither is the addition or the removal
 * of a namespace merged into a declaration (see {@link stripNamespaceHeader}), as its members
 * are compared as entries of their own.
 */
export function diff(base: Catalog, head: Catalog): CatalogDiff {
  const baseEntries = new Map(base.entries.map(entry => [entry.id, entry]))
  const headEntries = new Map(head.entries.map(entry => [entry.id, entry]))
  const result: CatalogDiff = { added: [], removed: [], modified: [] }
  for (const entry of head.entries) {
    const previous = baseEntries.get(entry.id)
    if (!previous) {
      if (entry.stability !== 'internal') result.added.push(entry)
      continue
    }
    if (previous.stability === 'internal' && entry.stability === 'internal') continue
    const changes: ChangeNature[] = []
    const overloads = (entry: ApiEntry) => JSON.stringify(entry.deprecatedOverloads ?? [])
    if (previous.stability !== entry.stability || !previous.deprecated !== !entry.deprecated || overloads(previous) !== overloads(entry)) changes.push('stability')
    if (stripNamespaceHeader(previous.signature) !== stripNamespaceHeader(entry.signature) || Boolean(previous.defaultOnly) !== Boolean(entry.defaultOnly)) changes.push('signature')
    if (changes.length) result.modified.push({ base: previous, head: entry, changes })
  }
  for (const entry of base.entries) {
    if (!headEntries.has(entry.id) && entry.stability !== 'internal') result.removed.push(entry)
  }
  return result
}

/** Whether a diff contains no changes. */
export function isEmptyDiff(diff: CatalogDiff) {
  return !diff.added.length && !diff.removed.length && !diff.modified.length
}
