// Whether two agent-total objects ({ awake, hibernating, total }) say the same.
export function sameAgentTotals(a, b) {
  if (!a || !b) return a === b
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) if (a[k] !== b[k]) return false
  return true
}
