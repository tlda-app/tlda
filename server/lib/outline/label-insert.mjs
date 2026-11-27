// Inserting a \label at a display row's attach point.
//
// An unlabelled row has an attach point (chain.mjs `attach`): the offset where
// a label would go. Opening it gives a zero-width span, so the only edit that
// can happen there is an insertion, and checkOpenedEdit keeps every other
// byte identical. These two functions decide what may be inserted: exactly
// one \label{key}, with a key no file of the project already uses.

export const LABEL_KEY = /^[A-Za-z0-9:._-]+$/

// Every \label{key} in a TeX source, outside comments, as key -> [line, ...].
// A `%` starts a comment unless it is escaped as `\%`.
export function labelKeysIn(text) {
  const keys = new Map()
  const lines = String(text).split('\n')
  lines.forEach((line, i) => {
    let code = line
    for (let k = 0; k < line.length; k++) {
      if (line[k] === '\\') { k++; continue }
      if (line[k] === '%') { code = line.slice(0, k); break }
    }
    for (const m of code.matchAll(/\\label\s*\{([^{}]*)\}/g)) {
      const key = m[1].trim()
      if (!keys.has(key)) keys.set(key, [])
      keys.get(key).push(i + 1)
    }
  })
  return keys
}

// The inserted text must be one \label{key} and nothing else, with a valid key
// that no file names yet. `sources` is [{ path, text }] for the project's
// accepted TeX files. Returns { ok: true, key } or { ok: false, error }.
export function checkLabelInsert(text, sources) {
  const m = /^\\label\{([^{}]*)\}$/.exec(String(text))
  if (!m) return { ok: false, error: `a label insertion is exactly \\label{key}; got ${JSON.stringify(String(text))}` }
  const key = m[1]
  if (!LABEL_KEY.test(key)) return { ok: false, error: `label key ${JSON.stringify(key)} must use only letters, digits and : . _ -` }
  const uses = []
  for (const { path, text: source } of sources) {
    const lines = labelKeysIn(source).get(key)
    if (lines) uses.push(...lines.map(line => `${path}:${line}`))
  }
  if (uses.length) return { ok: false, error: `\\label{${key}} is already used at ${uses.join(', ')}; choose another key` }
  return { ok: true, key }
}
