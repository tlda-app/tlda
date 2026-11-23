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
