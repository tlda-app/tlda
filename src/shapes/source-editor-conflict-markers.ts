import type { ChangeSet, Text } from '@codemirror/state'

export function hasConflictMarkers(text: string) {
  return text.includes('<<<<<<<') || text.includes('=======') || text.includes('>>>>>>>')
}

// If the previous document was clear, a new seven-character marker must
// intersect a changed range (including the join left by a deletion). Inspect
// six characters on either side so split insertions and joins are included.
export function conflictMarkersAfterChanges(previous: boolean, changes: ChangeSet, doc: Text) {
  if (changes.empty) return previous
  if (previous) return hasConflictMarkers(doc.toString())
  let found = false
  changes.iterChangedRanges((_from, _to, from, to) => {
    if (!found) found = hasConflictMarkers(doc.sliceString(Math.max(0, from - 6), Math.min(doc.length, to + 6)))
  })
  return found
}
