import type { ApiEntry, Catalog } from './types.ts'

/**
 * The nature of a change to an existing API entry:
 * - `stability`: the stability or the deprecation of the entry;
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
 * Compare two catalogs. Changes that involve only internal entries are omitted,
 * and differences in locations or comments are not changes.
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
    if (previous.stability !== entry.stability || !previous.deprecated !== !entry.deprecated) changes.push('stability')
    if (previous.signature !== entry.signature || Boolean(previous.defaultOnly) !== Boolean(entry.defaultOnly)) changes.push('signature')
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
