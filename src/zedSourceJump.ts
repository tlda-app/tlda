/**
 * Cmd-click from a rendered HTML/Quarto or SVG/LaTeX page to the exact source
 * file and line in Zed (`zed://file/...`), with a quiet, non-blocking status
 * pill when clicking a region without a source-line mapping or when no local
 * checkout is bound.
 */

import { STORE_HTTP } from './activeConfig'

const NOTICE_ATTR = 'data-source-jump-notice'
const NOTICE_DURATION_MS = 3200
const noticeTimers = new WeakMap<Document, ReturnType<typeof setTimeout>>()

export type ResolvedHtmlSourceTarget =
  | { kind: 'ignore' }
  | { kind: 'unmarked'; reason: string }
  | { kind: 'target'; file: string; line: number; column?: number }

export interface ZedJumpOptions {
  doc?: Document
  scheme?: 'zed' | 'texsync'
  fetchImpl?: typeof fetch
  onOpenUrl?: (url: string) => void
}

/** Format an absolute file path, line, and optional column into a `zed://file...` URL. */
export function formatZedFileUrl(
  filePath: string,
  line: number,
  column?: number,
  scheme: 'zed' | 'texsync' = 'zed',
): string {
  const normalized = filePath.startsWith('/') ? filePath : `/${filePath}`
  const encodedPath = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')
  const safeLine = Number.isInteger(line) && line >= 1 ? line : 1
  const pos = column && Number.isInteger(column) && column > 0 ? `${safeLine}:${column}` : `${safeLine}`
  return `${scheme}://file${encodedPath}:${pos}`
}

/**
 * Show a quiet, calm, auto-dismissing status notice in the document instead of
 * a blocking `window.alert` popup.
 */
export function showSourceJumpNotice(message: string, doc?: Document | null): HTMLElement | null {
  const targetDoc = doc || (typeof window !== 'undefined' ? window.document : null)
  if (!targetDoc?.body) return null

  let pill = targetDoc.querySelector<HTMLElement>(`[${NOTICE_ATTR}="true"]`)
  if (!pill) {
    pill = targetDoc.createElement('div')
    pill.setAttribute(NOTICE_ATTR, 'true')
    pill.setAttribute('role', 'status')
    pill.setAttribute('aria-live', 'polite')
    pill.style.cssText = [
      'position: fixed',
      'bottom: 20px',
      'left: 50%',
      'transform: translateX(-50%)',
      'background: rgba(24, 24, 27, 0.88)',
      'color: #e4e4e7',
      'padding: 6px 14px',
      'border-radius: 9999px',
      'font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18)',
      'pointer-events: none',
      'z-index: 9999',
      'opacity: 1',
      'transition: opacity 180ms ease',
    ].join('; ')
    targetDoc.body.appendChild(pill)
  }

  pill.textContent = message
  pill.style.opacity = '1'

  const prevTimer = noticeTimers.get(targetDoc)
  if (prevTimer) clearTimeout(prevTimer)
  const timer = setTimeout(() => {
    try {
      if (pill && pill.parentNode) pill.parentNode.removeChild(pill)
    } catch {
      // Ignore DOM removal errors on detached documents.
    }
    noticeTimers.delete(targetDoc)
  }, NOTICE_DURATION_MS)
  noticeTimers.set(targetDoc, timer)

  return pill
}

/**
 * Resolve the DOM target of a Cmd-click on rendered HTML into either:
 * - `ignore`: interactive control or link (`<a href>`, `<button>`, `<input>`, etc.)
 * - `unmarked`: prose/region with no `data-source-line` / `data-line` / `line-N` mapping
 * - `target`: `{ file, line, column? }`
 */
export function resolveHtmlSourceTarget(
  target: EventTarget | null,
  fallbackSourceFile = '',
): ResolvedHtmlSourceTarget {
  const el = target as Element | null
  if (!el || typeof el.closest !== 'function') return { kind: 'ignore' }

  if (
    el.closest(
      'a[href], button, input, textarea, select, label, summary, [contenteditable="true"], .doc-link, [role="button"], [role="tab"], [role="link"]',
    )
  ) {
    return { kind: 'ignore' }
  }

  const block = el.closest<HTMLElement>('[data-source-line], [data-line], [id^="line-"]')
  if (!block) {
    return { kind: 'unmarked', reason: 'No source line mapped for this region' }
  }

  const rawLine =
    block.getAttribute('data-source-line') ||
    block.getAttribute('data-line') ||
    block.id.match(/^line-(\d+)$/)?.[1] ||
    ''
  const line = Number(rawLine)
  if (!Number.isInteger(line) || line < 1) {
    return { kind: 'unmarked', reason: 'No source line mapped for this region' }
  }

  const file =
    block.closest('[data-source-file]')?.getAttribute('data-source-file') ||
    block.ownerDocument?.documentElement?.getAttribute('data-source-file') ||
    block.ownerDocument?.body?.getAttribute('data-source-file') ||
    fallbackSourceFile ||
    ''
  if (!file) {
    return { kind: 'unmarked', reason: `Line ${line} has no source file bound` }
  }

  const rawCol = block.getAttribute('data-source-column') || block.getAttribute('data-column')
  const column = rawCol ? Number(rawCol) : undefined
  return {
    kind: 'target',
    file,
    line,
    ...(column && Number.isInteger(column) && column > 0 ? { column } : {}),
  }
}

async function resolveProjectSourceDir(projectName: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(`${STORE_HTTP}/api/projects/${encodeURIComponent(projectName)}/directory`)
  const info = await res.json().catch(() => ({}))
  if (!res.ok || typeof info?.sourceDir !== 'string' || !info.sourceDir.startsWith('/')) {
    throw new Error(info?.error || `No local checkout bound for ${projectName}`)
  }
  return info.sourceDir
}

/**
 * Open a project file and 1-based line in Zed via `zed://file/...`.
 * Never uses `window.alert`; surfaces a calm status notice on missing checkout or unmapped lines.
 */
export async function openInZed(
  projectName: string,
  file: string,
  line: number,
  column?: number,
  options: ZedJumpOptions = {},
): Promise<{ ok: boolean; url?: string; reason?: string }> {
  const doc = options.doc || (typeof window !== 'undefined' ? window.document : undefined)
  if (!file || !Number.isInteger(line) || line < 1) {
    showSourceJumpNotice('No source line mapped for this region', doc)
    return { ok: false, reason: 'invalid-target' }
  }

  try {
    const fetchImpl = options.fetchImpl || fetch
    const filePath = file.startsWith('/')
      ? file
      : `${(await resolveProjectSourceDir(projectName, fetchImpl)).replace(/\/$/, '')}/${file.replace(/^\.\//, '')}`
    const url = formatZedFileUrl(filePath, line, column, options.scheme || 'zed')
    if (options.onOpenUrl) {
      options.onOpenUrl(url)
    } else if (doc) {
      const a = doc.createElement('a')
      a.href = url
      a.click()
    }
    return { ok: true, url }
  } catch {
    showSourceJumpNotice(`No local checkout bound for ${projectName}`, doc)
    return { ok: false, reason: 'missing-source-dir' }
  }
}

/**
 * Attach capture-phase Cmd-click (`metaKey` or `ctrlKey`) source-jump handling to a
 * rendered HTML document or iframe.
 */
export function attachHtmlSourceClick(
  doc: Document,
  projectName: string,
  sourceFile = '',
  options: ZedJumpOptions = {},
): () => void {
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return

    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null)
    const selection = win?.getSelection?.()
    if (selection && !selection.isCollapsed && String(selection).trim().length > 0) return

    const resolved = resolveHtmlSourceTarget(event.target, sourceFile)
    if (resolved.kind === 'ignore') return

    event.preventDefault()
    event.stopImmediatePropagation()

    if (resolved.kind === 'unmarked') {
      showSourceJumpNotice(resolved.reason, options.doc || doc)
      return
    }

    void openInZed(projectName, resolved.file, resolved.line, resolved.column, {
      doc: options.doc || doc,
      ...options,
    })
  }

  doc.addEventListener('click', click, true)
  return () => doc.removeEventListener('click', click, true)
}

/**
 * Handle Cmd-click on an SVG/LaTeX rendered page using its synctex `pageToSource`
 * mapping, opening the resolved line in Zed or showing a calm status notice when
 * the clicked vertical position has no synctex record.
 */
export async function handleSvgSourceClick(
  projectName: string,
  page: number | undefined,
  clickYFraction: number,
  pdfHeight: number,
  pageToSource: (page: number, y: number) => { file: string; line: number; column?: number } | null,
  options: ZedJumpOptions = {},
): Promise<{ ok: boolean; url?: string; reason?: string }> {
  const doc = options.doc || (typeof window !== 'undefined' ? window.document : undefined)
  if (!projectName || !page || typeof pageToSource !== 'function') {
    showSourceJumpNotice('No source line mapped for this region', doc)
    return { ok: false, reason: 'unmarked' }
  }
  const match = pageToSource(page, clickYFraction * pdfHeight)
  if (!match || !match.file || !Number.isInteger(match.line) || match.line < 1) {
    showSourceJumpNotice('No source line mapped for this region', doc)
    return { ok: false, reason: 'unmarked' }
  }
  return openInZed(projectName, match.file, match.line, match.column, { doc, ...options })
}
