// Whether two lists hold the same entries, by identity, in the same order. The
// fleet stores replace an object when it changes, so the same objects mean
// nothing a reader sees has changed.
export function sameEntries(a: readonly unknown[] | null | undefined, b: readonly unknown[] | null | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
