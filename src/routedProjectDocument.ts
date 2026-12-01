import type { Editor, TLShapeId } from 'tldraw'
import { log } from './logger'
import { createTemporaryMarkdownColumn } from './shapes/FleetPillShape'
import { followCommit, writeTransientPart } from './shapes/shared-transient-part'
import { openSpatialDocument, spatialMapActivationSource, spatialWorldDocuments } from './spatialDocumentWorld'
import { recordPlaceDeparture } from './placeStack'
import { readingPositionStore } from './readingPositionStore'
import { suppressFleetHudCameraTracking } from './wm/fleet-hud-state'

/**
 * A project's app link to a Markdown file that is not one of its document's
 * pages: `/docs/<project>/app/notes/x.html` beside a deck, or a note no root
 * reaches yet. It opens in the workspace, on the canvas, never as a detached
 * read-only page. A project document opens live at once. A file not yet linked
 * shows its preview at once, marked as being added, is adopted as a document
 * root, and swaps to the live document when that is served -- the same open
 * a chat chip makes.
 */
export type RoutedProjectDocument = {
  project: string
  /** The page the route names, e.g. `notes/wireframe.html`. */
  location: string
  /** Its Markdown source, project-relative. */
  file: string
  title: string
}

let pending: RoutedProjectDocument | null = null

export function setPendingRoutedDocument(document: RoutedProjectDocument | null) {
  pending = document
}

type Committed = { ok: true; outputFile: string; projectPath?: string } | { ok: false; error: string }

function linkCheckoutDocument(project: string, file: string, title: string): Promise<Committed> {
  return fetch(`/api/projects/${encodeURIComponent(project)}/parts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkoutPath: file, title }),
  }).then(async response => {
    const result = await response.json().catch(() => null)
    if (!response.ok || !result?.ok || !result.outputFile) return { ok: false as const, error: result?.error || `HTTP ${response.status}` }
    return { ok: true as const, outputFile: String(result.outputFile), ...(typeof result.projectPath === 'string' ? { projectPath: result.projectPath } : {}) }
  }).catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
}

async function openOnCanvas(editor: Editor, document: RoutedProjectDocument) {
  const { project, location, file, title } = document
  const listing = await fetch(`/api/projects/${encodeURIComponent(project)}/files`)
    .then(response => response.ok ? response.json() : null).catch(() => null)
  const live = Array.isArray(listing?.documents)
    ? listing.documents.find((entry: { outputFile?: string }) => entry.outputFile === location)
    : null
  const point = editor.getViewportPageBounds().center
  const meta = { materializedDoc: project, materializedFile: location, sourceFileName: file.split('/').pop() || file }
  let shapeId: TLShapeId
  if (live) {
    shapeId = (await createTemporaryMarkdownColumn(editor, point, live.title || title, '', meta,
      `/docs/${project}/${location}?t=${Date.now()}`)).shapeId as TLShapeId
  } else {
    const committing = linkCheckoutDocument(project, file, title)
    const transient = await writeTransientPart(project, { checkoutPath: file, title, clicked: true }).catch(error => {
      log.warn('routed-document', `${project}: no preview of ${file} while it is linked`, { error: String(error) })
      return null
    })
    if (transient) {
      shapeId = (await createTemporaryMarkdownColumn(editor, point, title, '', { ...meta, markdownPartState: 'filing' },
        `/docs/${project}/${transient.outputFile}?t=${Date.now()}`)).shapeId as TLShapeId
      followCommit(editor, shapeId, project, transient.partId, committing, error => {
        log.error('routed-document', `${project}: ${file} was not linked: ${error}`)
      })
    } else {
      const resolved = await committing
      if (!resolved.ok) throw new Error(`${file} was not linked: ${resolved.error}`)
      shapeId = (await createTemporaryMarkdownColumn(editor, point, title, '', { ...meta, materializedFile: resolved.outputFile },
        `/docs/${project}/${resolved.outputFile}?t=${Date.now()}`)).shapeId as TLShapeId
    }
  }
  const nodes = spatialWorldDocuments(editor, project)
  const source = spatialMapActivationSource(editor, nodes)
  const target = nodes.find(node => node.id === shapeId)
  if (!source || !target) return
  recordPlaceDeparture(editor)
  suppressFleetHudCameraTracking()
  openSpatialDocument(editor, source, target, editor.getCamera(), readingPositionStore(project))
}

/**
 * Open the routed document once the room has its own pages (the shape store
 * hydrates after mount) and the session's camera restore has run, so neither
 * lands on top of this open.
 */
export function openPendingRoutedDocument(editor: Editor | null) {
  const document = pending
  if (!editor || !document) return
  pending = null
  const started = Date.now()
  const ready = () => editor.getCurrentPageShapes().some(anyShape => {
    const shape = anyShape as { type: string, meta?: Record<string, unknown> }
    return (shape.type === 'html-page' || shape.type === 'svg-page') && !shape.meta?.spatialWorldDocument && !shape.meta?.temporaryMarkdownColumn
  })
  const attempt = () => {
    const restored = Boolean((window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt)
    if (!(ready() && (restored || Date.now() - started > 1500)) && Date.now() - started < 20_000) {
      window.setTimeout(attempt, 150)
      return
    }
    openOnCanvas(editor, document).catch(error => {
      log.error('routed-document', `${document.project}: ${document.location} did not open on the canvas`, { error: String(error) })
    })
  }
  attempt()
}
