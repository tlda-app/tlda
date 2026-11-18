import { diff } from '@codemirror/merge'

/** Preserve equal lines, then refine the changed spans into character changes. */
export function sourceTextDiffRanges(before, after) {
  // Comparing whole documents character by character can spend minutes in the
  // quadratic search. Equal lines give the same diff smaller independent spans
  // without deleting and recreating the Yjs items in those unchanged lines.
  const tokens = new Map()
  let nextToken = 1
  function encode(text) {
    let encoded = '', offset = 0
    const offsets = new Map([[0, 0]])
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
      if (!tokens.has(line)) {
        if (nextToken === 0xd800) nextToken = 0xe000
        tokens.set(line, String.fromCodePoint(nextToken++))
      }
      encoded += tokens.get(line)
      offset += line.length
      offsets.set(encoded.length, offset)
    }
    return { encoded, offsets }
  }
  const a = encode(before), b = encode(after)
  const changes = []
  for (const range of diff(a.encoded, b.encoded)) {
    const fromA = a.offsets.get(range.fromA), toA = a.offsets.get(range.toA)
    const fromB = b.offsets.get(range.fromB), toB = b.offsets.get(range.toB)
    if ([fromA, toA, fromB, toB].some(offset => offset === undefined)) {
      throw new Error('Source text diff split an encoded line')
    }
    // Keep precise character matching within a changed line too. An approximate
    // timeout/scan-limit fallback can recreate an unchanged interior substring
    // and thereby discard a disconnected editor's deletion of those old items.
    for (const change of diff(before.slice(fromA, toA), after.slice(fromB, toB))) {
      changes.push({
        fromA: fromA + change.fromA, toA: fromA + change.toA,
        fromB: fromB + change.fromB, toB: fromB + change.toB,
      })
    }
  }
  return changes
}
