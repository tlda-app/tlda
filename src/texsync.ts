/**
 * texsync:// URL scheme helper.
 * Opens source files in the local editor (Zed) via the texsync URL handler.
 */

import { STORE_HTTP } from './activeConfig'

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
    window.alert(`Could not open ${file}:${line} in the source editor: ${error instanceof Error ? error.message : String(error)}`)
  }
}
