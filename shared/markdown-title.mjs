const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
const TRAILING_HEADING_ATTRS_RE = /\s*\{[^{}]*\}\s*$/

function stripQuotesAndAttrs(raw) {
  let text = String(raw ?? '').trim()
  if (!text) return ''
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  } else if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    text = text.slice(1, -1).replace(/''/g, "'")
  }
  text = text.replace(TRAILING_HEADING_ATTRS_RE, '').trim()
  return text
}

export function titleFromMarkdown(source) {
  const raw = String(source ?? '')
  const fmMatch = raw.match(FRONTMATTER_RE)
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const m = line.match(/^title\s*:\s*(.+?)\s*$/)
      if (m) {
        const yamlTitle = stripQuotesAndAttrs(m[1])
        if (yamlTitle) return yamlTitle
      }
    }
  }

  const body = fmMatch ? raw.slice(fmMatch[0].length) : raw
  const withoutFences = body.replace(/^[ \t]*(```+|~~~+)[^\n]*\r?\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
  const heading = withoutFences.match(/^#\s+(.+?)\s*$/m)
  if (heading) {
    const h1Title = heading[1].replace(TRAILING_HEADING_ATTRS_RE, '').trim()
    if (h1Title) return h1Title
  }

  return null
}

export function markdownBasenameFallback(pathLike) {
  const normalized = String(pathLike ?? '').split(/[?#]/)[0].replace(/\\/g, '/')
  const base = normalized.split('/').filter(Boolean).pop() || ''
  return base.replace(/\.(md|markdown)$/i, '').trim()
}

/**
 * @param {string | null | undefined} chipPath
 * @param {string | null | undefined} [textContent]
 * @returns {string}
 */
export function sourceChipFallbackTitle(chipPath, textContent = '') {
  return markdownBasenameFallback(chipPath) || String(textContent ?? '').trim() || 'source'
}
