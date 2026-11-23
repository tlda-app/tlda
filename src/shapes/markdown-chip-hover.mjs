export const MARKDOWN_CHIP_SELECTOR = '.ref-chip-doc[data-path], .md-file-card[data-path], .ref-chip[data-file-ref], .file-line-ref[data-file]'

/**
 * The Markdown file a chat chip names, whichever way the message wrote it: a
 * file card, a shared-document chip, a bare path (`data-file-ref`, possibly
 * with `:line`) or a `file:line` reference. Null for any other file.
 */
export function markdownChipSource(chip) {
  if (!chip?.matches?.(MARKDOWN_CHIP_SELECTOR)) return null
  const data = chip.dataset
  const path = data.path
    || (data.fileRef ? String(data.fileRef).trim().replace(/:\d+(?:-\d+)?$/, '') : '')
    || data.file || ''
  const url = data.path ? data.url : undefined
  return /\.(md|markdown)$/i.test(path) ? { path, url } : null
}

/**
 * The lines a Markdown chip names: `path:N` or `path:N-M` written as a bare
 * path (`data-file-ref`) or as a `file:line` reference. Null for a chip with
 * no line, so it opens at the top.
 */
export function markdownChipLines(chip) {
  if (!markdownChipSource(chip)) return null
  const data = chip.dataset
  const written = data.fileRef ? /:(\d+)(?:-(\d+))?$/.exec(String(data.fileRef).trim()) : null
  const line = Number(written ? written[1] : data.file ? data.line : NaN)
  const endLine = Number(written ? written[2] : data.file ? data.endLine : NaN)
  if (!(line >= 1)) return null
  return endLine > line ? { line, endLine } : { line }
}

/** Match a chip to a live document, never by basename or an arbitrary suffix. */
export function findMarkdownChipShape(shapes, sourcePath, projectName, sourceDir = '') {
  const clean = value => String(value || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  const path = clean(sourcePath)
  if (!/\.(md|markdown)$/i.test(path)) return null
  const root = clean(sourceDir).replace(/\/$/, '')
  const relative = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
  if (relative.split('/').includes('..')) return null
  const matches = shapes.filter(shape => {
    if (shape.type !== 'html-page') return false
    if (shape.meta?.materializedDoc === projectName) {
      if (clean(shape.meta?.materializedSourcePath) === path) return true
      if (!relative.startsWith('/') && clean(shape.meta?.materializedFile) === relative.replace(/\.(md|markdown)$/i, '.html')) return true
    }
    if (clean(shape.meta?.sharedDocPath) === path) return true
    let route
    try { route = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname } catch { return false }
    const prefix = `/docs/${encodeURIComponent(projectName || '')}/`
    if (!projectName || !route.startsWith(prefix)) return false
    return clean(shape.props?.source) === relative
  })
  return matches.length === 1 ? matches[0] : null
}

/** Read only through the existing uploaded-file or message-owner route. */
export async function loadMarkdownChipPreview({ path, url, eventId, base, signal }, fetcher = fetch) {
  let route
  if (url) {
    const target = new URL(url, base)
    if (target.origin === new URL(base).origin && target.pathname === '/api/file' && target.searchParams.has('path')) route = target
  }
  if (!route) {
    if (!eventId) throw new Error('This file has no recorded source. Click to open it.')
    route = new URL('/api/file-preview', base)
    route.searchParams.set('event', String(eventId))
    route.searchParams.set('path', path)
  }
  route.searchParams.set('render', 'markdown')
  const response = await fetcher(route.href, { signal })
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).trim()
    let detail = body
    try { detail = JSON.parse(body).error || body } catch { /* plain-text error body */ }
    throw new Error(`This document could not be previewed (${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}). Click to open it.`)
  }
  signal.throwIfAborted()
  const result = await response.json()
  signal.throwIfAborted()
  if (typeof result.html !== 'string') throw new Error('This document could not be previewed: the server returned no rendered page. Click to open it.')
  return result.html
}
