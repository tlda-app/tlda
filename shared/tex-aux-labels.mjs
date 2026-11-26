import { maskTexComments } from './symbolic-reading.mjs'
// Hyperref's fourth newlabel field is the compiled destination. The source
// label prefix and printed number need not identify that destination uniquely.
export function parseAuxLabels(text) {
  function group(start) {
    while (/\s/.test(text[start] || '') && start < text.length) start++
    if (text[start] !== '{') return null
    let depth = 1
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === '\\') { i++; continue }
      if (text[i] === '{') depth++
      if (text[i] === '}' && --depth === 0) return { value: text.slice(start + 1, i), end: i + 1 }
    }
    return null
  }
  const labels = []
  for (const match of text.matchAll(/\\newlabel\s*(?=\{)/g)) {
    const key = group(match.index + match[0].length)
    if (!key || key.value.includes('@')) continue
    let pos = key.end
    while (/\s/.test(text[pos] || '') && pos < text.length) pos++
    if (text[pos++] !== '{') continue
    const fields = []
    for (let i = 0; i < 4; i++) {
      const field = group(pos)
      if (!field) break
      fields.push(field.value)
      pos = field.end
    }
    const page = Number.parseInt(fields[1], 10)
    if (!Number.isFinite(page)) continue
    labels.push({ label: key.value, number: fields[0].trim(), page, title: (fields[2] || '').trim(), anchor: fields[3] || '' })
  }
  return labels
}

// cleveref records each label's reference type beside it, as
// \newlabel{key@cref}{{[type][counter value][prefix]number}{[page]...}}. That
// type is what \cref and \Cref name, including theorems that share a counter,
// so it is read from here rather than from the label's spelling.
export function parseAuxCrefTypes(text) {
  const types = new Map()
  for (const match of String(text || '').matchAll(/\\newlabel\s*\{([^{}]+)@cref\}\s*\{\s*\{\[([^\]]*)\]/g)) {
    if (match[2]) types.set(match[1], match[2])
  }
  return types
}

// The names a paper gives cleveref: \Crefname{type}{singular}{plural}, or
// \crefname, whose singular cleveref capitalises for \Cref. Commented-out
// lines are not read (an escaped \% is not a comment): TeX never sees them.
export function sourceCrefNames(texts) {
  const names = new Map()
  const lower = new Map()
  for (const text of texts) {
    for (const match of maskTexComments(String(text || '')).matchAll(/\\(Crefname|crefname)\s*\{([^{}]+)\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
      const [, command, type, singular] = match
      if (command === 'Crefname') names.set(type.trim(), singular.trim())
      else lower.set(type.trim(), singular.trim())
    }
  }
  for (const [type, singular] of lower) if (!names.has(type) && singular) names.set(type, singular[0].toUpperCase() + singular.slice(1))
  return names
}
