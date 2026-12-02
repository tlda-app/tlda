import type { LookupData, LookupEntry } from './synctexLookup'

/**
 * A line's entry, by its bare key (one document) or qualified with a file (a
 * merged project lookup, where every key names its file). A bare reference
 * means the lookup's own document, the first one merged.
 */
export function lookupLineEntry(lookup: LookupData, line: number, file?: string | null): LookupEntry | undefined {
  const own = String(file || lookup.meta?.texFile || '').replace(/^\.\//, '')
  return lookup.lines[String(line)] ?? (own ? lookup.lines[`${own}:${line}`] : undefined)
}

