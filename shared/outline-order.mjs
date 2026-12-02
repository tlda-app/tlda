/** Indices of a longest strictly increasing run of the non-negative values. */
export function longestIncreasingRun(values) {
  const tails = []
  const prev = new Array(values.length).fill(-1)
  values.forEach((v, i) => {
    if (v < 0) return
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (values[tails[mid]] < v) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]
    tails[lo] = i
  })
  const out = new Set()
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) out.add(k)
  return out
}
