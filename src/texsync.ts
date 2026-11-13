/**
 * texsync:// URL scheme helper.
 * Opens source files in the local editor (Zed) via the texsync URL handler.
 */

import { STORE_HTTP } from './activeConfig'

const NOTICE_ATTR = 'data-source-jump-notice'
const NOTICE_DURATION_MS = 3200
const noticeTimers = new WeakMap<Document, ReturnType<typeof setTimeout>>()

/**
 * Show a quiet, calm, auto-dismissing status notice in the document instead of
 * a blocking `window.alert` modal when a source jump has no mapping or binding.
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

/** Ask the owning daemon for its current linked checkout, including moves. */
async function getSourceDir(projectName: string): Promise<string> {
  const res = await fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(projectName)}/directory`)
  const info = await res.json()
  if (!res.ok || typeof info?.sourceDir !== 'string' || !info.sourceDir.startsWith('/')) {
    throw new Error(info?.error || `${projectName}: linked source directory unavailable (HTTP ${res.status})`)
  }
  return info.sourceDir
}

/** Open a source file at a line in the local editor via texsync:// URL. */
export async function openInEditor(projectName: string, file: string, line: number, column?: number) {
  try {
    if (!file || !Number.isInteger(line) || line < 1) throw new Error('No source location is available for this passage')
    const sourceDir = await getSourceDir(projectName)
    const filePath = file.startsWith('/') ? file : `${sourceDir.replace(/\/$/, '')}/${file.replace(/^\.\//, '')}`
    const position = column && Number.isInteger(column) && column > 0 ? `${line}:${column}` : `${line}`
    const a = window.document.createElement('a')
    a.href = `texsync://file${encodeURI(filePath).replace(/#/g, '%23').replace(/\?/g, '%3F')}:${position}`
    a.click()
  } catch (error) {
    showSourceJumpNotice(`Could not open ${file}:${line} in the source editor: ${error instanceof Error ? error.message : String(error)}`)
  }
}
