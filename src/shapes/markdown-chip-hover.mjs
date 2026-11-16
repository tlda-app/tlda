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
  if (!response.ok) throw new Error(response.status === 413 ? 'This document is too large to preview. Click to open it.' : 'This document could not be previewed. Click to open it.')
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 1024 * 1024) throw new Error('This document is too large to preview. Click to open it.')
      chunks.push(value)
    }
    signal.throwIfAborted()
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    const result = JSON.parse(new TextDecoder().decode(bytes))
    if (typeof result.html !== 'string') throw new Error('This document could not be previewed. Click to open it.')
    return result.html
  } finally { await reader.cancel(); reader.releaseLock() }
}
