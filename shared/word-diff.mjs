/**
 * Word-level diff of two token sequences (Myers' O(ND) algorithm).
 *
 * The compare view diffs what the reader sees: the words of two rendered
 * pages. A page holds thousands of words and two versions differ in few of
 * them, so the cost has to follow the size of the difference, not the product
 * of the lengths; Myers does.
 *
 * `diffTokens(a, b)` returns, for each side, which token indices changed, and
 * the pairs of indices that matched. Tokens are compared as strings.
 */
export function diffTokens(a, b) {
  const n = a.length
  const m = b.length
  // Common prefix and suffix are matched outright; Myers runs on the middle.
  let start = 0
  while (start < n && start < m && a[start] === b[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }

  const matches = []
  for (let i = 0; i < start; i++) matches.push([i, i])
  const middle = myers(a, b, start, endA, start, endB)
  for (const pair of middle) matches.push(pair)
  for (let i = 0; i < n - endA; i++) matches.push([endA + i, endB + i])

  const matchedA = new Set(matches.map(([i]) => i))
  const matchedB = new Set(matches.map(([, j]) => j))
  const deleted = []
  const added = []
  for (let i = 0; i < n; i++) if (!matchedA.has(i)) deleted.push(i)
  for (let j = 0; j < m; j++) if (!matchedB.has(j)) added.push(j)
  return { matches, deleted, added }
}

function myers(a, b, a0, a1, b0, b1) {
  const n = a1 - a0
  const m = b1 - b0
  if (n === 0 || m === 0) return []
  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 2)
  const trace = []
  let found = -1
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1]
      else x = v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) { x++; y++ }
      v[offset + k] = x
      if (x >= n && y >= m) { found = d; break }
    }
    if (found >= 0) break
  }
  // Walk the trace back to recover the matched diagonals.
  const pairs = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const vPrev = trace[d]
    const k = x - y
    let prevK
    if (k === -d || (k !== d && vPrev[offset + k - 1] < vPrev[offset + k + 1])) prevK = k + 1
    else prevK = k - 1
    const prevX = vPrev[offset + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) { x--; y--; pairs.push([a0 + x, b0 + y]) }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) { x--; y--; pairs.push([a0 + x, b0 + y]) }
  return pairs.reverse()
}
