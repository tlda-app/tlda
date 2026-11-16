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
