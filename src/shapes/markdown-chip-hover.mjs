import { GUIDANCE_PROJECT, guidanceSkillPath } from '../../shared/guidance-project.mjs'

export const MARKDOWN_CHIP_SELECTOR = '.ref-chip-doc[data-path], .md-file-card[data-path], .ref-chip[data-file-ref], .file-line-ref[data-file], .ref-chip[data-skill-ref]'

/**
 * A document opened from a chip is titled by its file's name: never the chip's
 * text, which is the whole path for a path written in a message and carries the
 * chip's icon for an upload. Drops a `:line` or `:start-end` suffix.
 */
export function chipFileTitle(path) {
  const clean = String(path || '').replace(/[?#].*$/, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\/+$/, '')
  return clean.split('/').pop() || ''
}

/**
 * The Markdown file a chat chip names, whichever way the message wrote it: a
 * file card, a shared-document chip, a bare path (`data-file-ref`, possibly
 * with `:line`), a `file:line` reference, or a skill in the guidance project.
 */
export function markdownChipSource(chip) {
  if (!chip?.matches?.(MARKDOWN_CHIP_SELECTOR)) return null
  const data = chip.dataset
  if (data.skillRef) return { path: guidanceSkillPath(data.skillRef), sourceProject: GUIDANCE_PROJECT }
  const path = data.path
    || (data.fileRef ? String(data.fileRef).trim().replace(/:\d+(?:-\d+)?$/, '') : '')
    || data.file || ''
  const url = data.path ? data.url : undefined
  return /\.(md|markdown)$/i.test(path) ? { path, url } : null
}

/**
 * The `.qmd`, `.tex` or `.pdf` file a chat chip names, written any of the ways
 * `markdownChipSource` reads, with its upload and the line it names, if any.
 */
export function sourcePlaceChipSource(chip) {
  if (!chip?.matches?.(MARKDOWN_CHIP_SELECTOR) || chip.dataset.skillRef) return null
  const data = chip.dataset
  const written = data.fileRef ? /^(.*?)(?::(\d+)(?:-\d+)?)?$/.exec(String(data.fileRef).trim()) : null
  const path = data.path || written?.[1] || data.file || ''
  if (!/\.(qmd|tex|pdf)$/i.test(path)) return null
  const line = Number(written?.[2] || (data.file ? data.line : NaN))
  return { path, url: data.path ? data.url : undefined, ...(line >= 1 ? { line } : {}) }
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

/** Read the rendered page from the project, upload or message that owns it.
 * @param {{path: string, url?: string, sourceProject?: string, eventId?: string | number | null, base: string, signal: AbortSignal}} source
 */
export async function loadMarkdownChipPreview({ path, url, sourceProject, eventId, base, signal }, fetcher = fetch) {
  let route
  if (sourceProject) {
    route = new URL(`/api/projects/${encodeURIComponent(sourceProject)}/markdown-preview`, base)
    route.searchParams.set('page', path)
  } else if (url) {
    const target = new URL(url, base)
    if (target.origin === new URL(base).origin && target.pathname === '/api/file' && target.searchParams.has('path')) route = target
  }
  if (!route) {
    if (!eventId) throw new Error('This file has no recorded source. Click to open it.')
    route = new URL('/api/file-preview', base)
    route.searchParams.set('event', String(eventId))
    route.searchParams.set('path', path)
  }
  if (!sourceProject) route.searchParams.set('render', 'markdown')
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

/** The same Markdown document backs an eye preview and a pinned skill chip.
 * @returns {Promise<Pick<import('../wm/annotation-viewer-surface').AnnotationViewerSurfaceInput, 'surfaceKey' | 'bounds' | 'shapeIds' | 'useFullBounds' | 'frame'> | null>}
 */
export async function markdownChipViewerContent(editor, chip, markdown, { projectName, sourceShapeId, eventId, base, signal }, fetcher = fetch) {
  const { path, url, sourceProject } = markdown
  let found
  if (!sourceProject || sourceProject === projectName) {
    found = findMarkdownChipShape(editor.getCurrentPageShapes(), path, projectName)
    // Only the owning daemon can match an absolute path to the project's checkout.
    if (!found && projectName && !url && path.startsWith('/')) {
      try {
        const response = await fetcher(`/api/projects/${encodeURIComponent(projectName)}/directory`, { signal })
        const directory = response.ok ? await response.json() : null
        if (directory?.sourceDir) found = findMarkdownChipShape(editor.getCurrentPageShapes(), path, projectName, directory.sourceDir)
      } catch { /* An unavailable binding leaves the message's file preview. */ }
    }
  }
  if (signal.aborted) return null
  const bounds = found && editor.getShapePageBounds(found.id)
  if (bounds) return {
    surfaceKey: `${sourceShapeId}:markdown:${found.id}`,
    bounds: { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h }, shapeIds: [found.id], useFullBounds: true,
  }
  let html, problem
  try {
    html = await loadMarkdownChipPreview({ path, url, sourceProject, eventId, base, signal }, fetcher)
  } catch (error) {
    if (signal.aborted) return null
    problem = error instanceof Error ? error.message : String(error)
  }
  const lines = markdownChipLines(chip)
  return {
    surfaceKey: `${sourceShapeId}:markdown-preview:${sourceProject ? sourceProject + ':' : ''}${path}`,
    bounds: { x: 0, y: 0, w: 1, h: 1 },
    frame: { mode: 'section', path: '', href: url || '', at: null, srcDoc: html, problem,
      markdownSource: { path, url, projectName, sourceShapeId, ...(sourceProject ? { sourceProject } : { eventId }) },
      place: lines ? { kind: 'line', ...lines } : { kind: 'slide', slideId: '' } },
  }
}
