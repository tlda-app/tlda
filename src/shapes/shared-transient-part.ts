import type { Editor, TLShapeId } from 'tldraw'
import { log } from '../logger'
import { appendToken } from '../authToken'
import { openProjectName } from '../openProjectName'
import { htmlIframeElements, whenHtmlIframeLoaded } from '../htmlIframeRegistry'

/**
 * The transient part of a shared document: written into the open project's
 * parts (outside source, no commit, no build) when the document is shared,
 * shown at once when it is clicked, and deleted once the click path's commit of
 * the same document is served. See POST /api/projects/:name/parts/transient.
 */

// `clicked` marks a click or Go: a use, which keeps the part recent in the
// project's transient-part cache. A share is not marked.
type TransientSource = { sourceUrl?: string; sourceProject?: string; sourcePath?: string; event?: string | number; title?: string; clicked?: boolean }
type Committed = Promise<{ ok: true; outputFile: string; projectPath?: string } | { ok: false; error: string }>

export async function writeTransientPart(projectName: string, body: TransientSource) {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectName)}/parts/transient`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result?.ok || !result.partId || !result.outputFile) {
    throw new Error(result?.error || `transient part: HTTP ${response.status}`)
  }
  return { partId: String(result.partId), outputFile: String(result.outputFile) }
}

/**
 * On arrival, a shared document becomes a transient part of the open project.
 * Nothing opens. A failure here is only logged: no one has clicked, and the
 * click writes (or finds) the same part again and reports its own failure.
 */
export function writeSharedTransientPart(body: TransientSource) {
  const project = openProjectName()
  if (!project) return
  void writeTransientPart(project, body)
    .catch(error => log.error('chat-document', `shared document was not prepared in ${project}`, { ...body, error: String(error) }))
}

function deleteTransientPart(projectName: string, partId: string) {
  return fetch(`/api/projects/${encodeURIComponent(projectName)}/parts/${encodeURIComponent(partId)}`, { method: 'DELETE' })
    .catch(error => log.error('chat-document', `transient part ${partId} of ${projectName} was not deleted`, { error: String(error) }))
}

/**
 * When the click path's commit is served, the column swaps from its transient
 * part to the committed document at the reader's scroll position, and the
 * transient part is deleted. If filing fails, the existing preview remains
 * readable under the usual transient-part cache policy.
 */
export function followCommit(
  editor: Editor,
  columnId: string,
  projectName: string,
  partId: string,
  committing: Committed,
  fail: (error: string) => void,
) {
  const id = columnId as TLShapeId
  const previewUrl = (editor.getShape(id)?.props as { url?: string } | undefined)?.url
  void committing.then(async resolved => {
    const shape = editor.getShape(id)
    if (!shape) {
      if (!resolved.ok) fail(resolved.error)
      else await deleteTransientPart(projectName, partId)
      return
    }
    // A later open can reuse this shape before the older request finishes.
    // Its result and reader position belong to that later open.
    if ((shape.props as { url?: string }).url !== previewUrl) return
    if (!resolved.ok) {
      editor.run(() => editor.updateShape({
        id, type: shape.type, meta: { markdownPartState: 'unconfirmed' },
      }), { ignoreShapeLock: true })
      fail(resolved.error)
      return
    }
    const frame = htmlIframeElements.get(columnId)?.contentWindow
    const scrollX = frame?.scrollX || 0
    const scrollY = frame?.scrollY || 0
    const url = `/docs/${projectName}/${resolved.outputFile}?t=${Date.now()}`
    const waiting = whenHtmlIframeLoaded(columnId, new URL(appendToken(`${url}&_tldaShape=${columnId}`), window.location.href).href)
    const timeout = window.setTimeout(waiting.dispose, 10000)
    editor.run(() => editor.updateShape({
      id, type: shape.type,
      props: { url, ...(resolved.projectPath ? { source: resolved.projectPath } : {}) },
      meta: { ...shape.meta, markdownPartState: null, materializedFile: resolved.outputFile, materializedProjectPath: resolved.projectPath || null },
    } as Parameters<Editor['updateShape']>[0]), { ignoreShapeLock: true })
    const loaded = await waiting.loaded
    window.clearTimeout(timeout)
    const currentUrl = (editor.getShape(id)?.props as { url?: string } | undefined)?.url
    if (loaded && currentUrl === url && (scrollX || scrollY)) htmlIframeElements.get(columnId)?.contentWindow?.scrollTo(scrollX, scrollY)
    if (!currentUrl || new URL(currentUrl, window.location.href).pathname !== `/docs/${projectName}/parts/${partId}.html`) {
      await deleteTransientPart(projectName, partId)
    }
  })
}
