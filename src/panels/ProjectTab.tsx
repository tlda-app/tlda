import { useCallback, useContext, useEffect, useState } from 'react'
import { useEditor, useValue } from 'tldraw'
import { ProjectContext, PanelContext } from '../PanelContext'
import { recordPlaceDeparture } from '../placeStack'
import {
  SPATIAL_MAP_ZOOM,
  clearSavedSpatialMapView,
  currentSpatialDocument,
  getSavedSpatialMapView,
  openSpatialDocument,
  placeSpatialDocument,
  saveSpatialMapView,
  spatialDocumentIdentity,
  spatialDocumentShapeId,
  spatialWorldBounds,
  spatialWorldDocuments,
  spatialMapActivationSource,
  zoomToSpatialWorld,
} from '../spatialDocumentWorld'
import { selectSpatialWorldNode } from '../spatialDocumentWorldUi'
import { suppressFleetHudCameraTracking } from '../wm/fleet-hud-state'
import { readingPositionStore } from '../readingPositionStore'
import { keepDeckPresentation } from '../deckNavHandshake'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { htmlDocHealth } from '../shapes/HtmlPageShape'
import type { DocHealthReport } from '../shapes/HtmlPageShape'

type ProjectDocument = { sourceFile: string; outputFile: string; title: string; format: string }
export function ProjectTab({ query = '' }: { query?: string }) {
  const editor = useEditor()
  const project = useContext(ProjectContext)
  const panel = useContext(PanelContext)
  const nodes = useValue(
    'project-tab-spatial-documents',
    () => spatialWorldDocuments(editor, project?.projectName, project?.title),
    [editor, project?.projectName, project?.title],
  )
  const zoom = useValue('project-tab-zoom', () => editor.getZoomLevel(), [editor])
  const [projectDocuments, setProjectDocuments] = useState<ProjectDocument[]>([])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  useEffect(() => {
    if (!project?.projectName) return
    let active = true
    fetch(`/api/projects/${encodeURIComponent(project.projectName)}/files`)
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (active) setProjectDocuments(Array.isArray(payload?.documents) ? payload.documents : [])
      })
      .catch(() => { if (active) setProjectDocuments([]) })
    return () => { active = false }
  }, [project?.projectName])
  const normalizedQuery = query.trim().toLowerCase()
  // Every row IS an existing map node and opens by node id: selecting a
  // document must never rewrite its shape URL or title, which is what the
  // unplaced-document path does (and must keep doing only for genuinely
  // unplaced documents). The payload only orders rows in server order and
  // never supplies titles — the placed display title is what the user reads,
  // and payload stems would replace it with a basename.
  const payloadOrder = new Map<string, number>()
  for (const [index, document] of projectDocuments.entries()) {
    payloadOrder.set(document.outputFile, index)
    const unprefixed = document.outputFile.replace(/^_book\//, '')
    payloadOrder.set(unprefixed, index)
    payloadOrder.set(`_book/${unprefixed}`, index)
  }
  const orderOf = (path?: string) => {
    if (!path) return Number.MAX_SAFE_INTEGER
    const unprefixed = path.replace(/^_book\//, '')
    return payloadOrder.get(path) ?? payloadOrder.get(unprefixed) ?? payloadOrder.get(`_book/${unprefixed}`) ?? Number.MAX_SAFE_INTEGER
  }
  type ProjectRow = { key: string; title: string; nodeId: string }
  const mapRows: ProjectRow[] = []
  for (const node of nodes) {
    if (node.documentRef.kind !== 'primary' && node.documentRef.kind !== 'materialized' && node.documentRef.kind !== 'shared') continue
    if (node.documentRef.kind !== 'primary' && !node.documentRef.path) continue
    mapRows.push({ key: node.id, title: node.title, nodeId: node.id })
  }
  // A declared root that is not on the map yet -- a lazy Markdown note beside
  // a deck -- is still one of the project's documents, and this panel is the
  // way onto it. Removing these rows (237ee9836) left such a document with no
  // way onto the canvas at all. An SVG output is a TeX target the primary
  // build places itself, so it has no unplaced path here.
  // The primary document's map node carries no path; its pages' URLs do.
  const primaryPaths = useValue('project-tab-primary-paths', () => {
    const prefix = `/docs/${encodeURIComponent(project?.projectName ?? '')}/`
    return editor.getCurrentPageShapes().flatMap(anyShape => {
      const shape = anyShape as { type: string, meta?: Record<string, unknown>, props: unknown }
      if (shape.type !== 'html-page' || shape.meta?.spatialWorldDocument || shape.meta?.temporaryMarkdownColumn) return []
      const url = String((shape.props as { url?: unknown }).url || '')
      const pathname = url ? new URL(url, window.location.href).pathname : ''
      return pathname.startsWith(prefix) ? [decodeURIComponent(pathname.slice(prefix.length))] : []
    })
  }, [editor, project?.projectName])
  const placedPaths = new Set([
    ...primaryPaths,
    ...nodes.flatMap(node => node.documentRef.path ? [node.documentRef.path] : []),
  ].flatMap(path => [path, path.replace(/^_book\//, '')]))
  const unplacedDocuments = projectDocuments.filter(document =>
    document.format !== 'svg' &&
    !placedPaths.has(document.outputFile) &&
    !placedPaths.has(document.outputFile.replace(/^_book\//, '')) &&
    (!normalizedQuery || document.title.toLowerCase().includes(normalizedQuery)),
  )
  const visibleProjectRows = mapRows
    .filter(row => !normalizedQuery || row.title.toLowerCase().includes(normalizedQuery))
    .sort((a, b) => {
      const aNode = nodes.find(n => n.id === a.nodeId)
      const bNode = nodes.find(n => n.id === b.nodeId)
      const aPrimary = aNode?.documentRef.kind === 'primary'
      const bPrimary = bNode?.documentRef.kind === 'primary'
      if (aPrimary !== bPrimary) return aPrimary ? -1 : 1
      return orderOf(aNode?.documentRef.path) - orderOf(bNode?.documentRef.path)
    })

  const toggleMap = useCallback(() => {
    const saved = getSavedSpatialMapView(editor)
    if (zoom <= SPATIAL_MAP_ZOOM && saved) {
      editor.setCamera(saved.camera, { animation: { duration: 300 } })
      clearSavedSpatialMapView(editor)
      if (saved.presentation) keepDeckPresentation(editor, saved.presentation.shapeId, saved.presentation.ownerShapeId)
      return
    }
    const bounds = spatialWorldBounds(nodes)
    if (!bounds) return
    saveSpatialMapView(editor, {
      camera: editor.getCamera(),
      sourceNodeId: currentSpatialDocument(editor, nodes)?.id ?? null,
    })
    zoomToSpatialWorld(editor, bounds, nodes.find(node => node.documentRef.kind === 'primary'))
  }, [editor, nodes, zoom])

  const activate = useCallback((nodeId: string) => {
    const node = nodes.find(candidate => candidate.id === nodeId)
    if (!node) return
    const saved = getSavedSpatialMapView(editor)
    const source = spatialMapActivationSource(editor, nodes)
    if (!source) return
    recordPlaceDeparture(editor)
    selectSpatialWorldNode(node.id)
    clearSavedSpatialMapView(editor)
    suppressFleetHudCameraTracking()
    openSpatialDocument(
      editor,
      source,
      node,
      saved?.camera ?? editor.getCamera(),
      readingPositionStore(project?.projectName ?? 'document'),
      saved?.presentation,
    )
  }, [editor, nodes, project?.projectName])

  const openUnplaced = useCallback((document: ProjectDocument) => {
    if (!project?.projectName) return
    const source = spatialMapActivationSource(editor, nodes)
    if (!source) return
    const url = `/docs/${encodeURIComponent(project.projectName)}/${document.outputFile}`
    const identity = spatialDocumentIdentity(document.title, url, { materializedFile: document.outputFile })
    const shapeId = spatialDocumentShapeId(identity)
    // The page names its source file, as every other document page does: notes
    // anchored to source read it (annotationSourceAnchor). A page opened before
    // it was set gets it now.
    const existing = editor.getShape(shapeId) as { props?: { source?: string } } | undefined
    if (existing && document.sourceFile && !existing.props?.source) {
      editor.run(() => editor.updateShape({ id: shapeId, type: 'html-page', props: { source: document.sourceFile } } as never), { ignoreShapeLock: true })
    }
    if (!existing) {
      const bounds = placeSpatialDocument(editor, identity, source, { w: 800, h: 1200 }, editor.getViewportPageBounds().center)
      editor.createShape({
        id: shapeId,
        type: 'html-page',
        x: bounds.x,
        y: bounds.y,
        isLocked: true,
        props: { w: 800, h: 1200, url, ...(document.sourceFile ? { source: document.sourceFile } : {}) },
        meta: {
          spatialWorldDocument: true,
          spatialWorldIdentity: identity,
          spatialWorldTitle: document.title,
          materializedDoc: project.projectName,
          materializedFile: document.outputFile,
        },
      } as never)
    }
    const target = spatialWorldDocuments(editor, project.projectName, project.title).find(node => node.id === shapeId)
    if (!target) return
    recordPlaceDeparture(editor)
    selectSpatialWorldNode(target.id)
    clearSavedSpatialMapView(editor)
    suppressFleetHudCameraTracking()
    openSpatialDocument(editor, source, target, editor.getCamera(), readingPositionStore(project.projectName))
  }, [editor, nodes, project?.projectName, project?.title])

  return (
    <div className="doc-panel-content project-tab">
      {panel?.onTogglePreviewUpdates && (
        <>
          <button
            type="button"
            className="project-document-row"
            aria-pressed={!!panel.previewUpdatesPaused}
            onClick={panel.onTogglePreviewUpdates}
          >
            {panel.previewUpdatesPaused ? 'Resume preview updates' : 'Pause preview updates'}
          </button>
          {panel.previewUpdatesPaused && (
            <p role="status">
              Preview paused{panel.pendingPreviewVersion ? ' — a newer build is waiting' : ''}. Editing, saving and builds continue.
            </p>
          )}
        </>
      )}
      <ImageRecovery />
      {nodes.length > 0 && (
        <ProjectMapButton
          returning={zoom <= SPATIAL_MAP_ZOOM && !!getSavedSpatialMapView(editor)}
          onNavigate={toggleMap}
        />
      )}
      {visibleProjectRows.length === 0 && unplacedDocuments.length === 0 && <div className="panel-empty">No documents found</div>}
      {visibleProjectRows.map(row => (
        <button
          type="button"
          key={row.key}
          className={`project-document-row${selectedNodeId === row.nodeId ? ' active' : ''}`}
          onClick={() => {
            setSelectedNodeId(row.nodeId)
            activate(row.nodeId)
          }}
        >
          {row.title}
        </button>
      ))}
      {unplacedDocuments.map(document => (
        <button
          type="button"
          key={document.sourceFile}
          className="project-document-row"
          onClick={() => openUnplaced(document)}
        >
          {document.title}
        </button>
      ))}
    </div>
  )
}

function ImageRecovery() {
  const editor = useEditor()
  const shapeIds = useValue('image-recovery-pages', () => editor.getCurrentPageShapes()
    .filter(shape => String(shape.type) === 'html-page').map(shape => shape.id), [editor])
  const [reports, setReports] = useState(() => new Map<string, DocHealthReport>(shapeIds.flatMap(id => {
      const report = htmlDocHealth.get(id)
      return report ? [[id, report] as const] : []
  })))
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const { type, shapeId, report } = event.data ?? {}
      if (type !== 'tlda-doc-health' || !shapeIds.includes(shapeId)) return
      if (event.source !== htmlIframeElements.get(shapeId)?.contentWindow) return
      setReports(previous => new Map(previous).set(shapeId, report))
    }
    window.addEventListener('message', receive)
    for (const id of shapeIds) {
      htmlIframeElements.get(id)?.contentWindow?.postMessage({ type: 'tlda-request-doc-health' }, '*')
    }
    return () => window.removeEventListener('message', receive)
  }, [shapeIds])
  const failedIds = shapeIds.filter(id => Number(reports.get(id)?.images?.failed) > 0)
  if (!failedIds.length) return null
  return (
    <button
      type="button"
      className="project-document-row"
      onClick={() => {
        for (const id of failedIds) {
          htmlIframeElements.get(id)?.contentWindow?.postMessage({ type: 'tlda-retry-images' }, '*')
        }
      }}
    >
      Retry failed images
    </button>
  )
}

// The live-canvas minimap rendered only the current tldraw page, and a book's
// chapters have lived on one page each since 797d571cf — so the "project map"
// was one chapter's rectangle in a grey box. A labelled button until a
// multi-page minimap exists.
function ProjectMapButton({
  returning,
  onNavigate,
}: {
  returning: boolean
  onNavigate: () => void
}) {
  return (
    <button
      type="button"
      className="project-map-navigate project-map-navigate-labelled"
      aria-label={returning ? 'Return to document view' : 'zoom out to project map'}
      title={returning ? 'Return to document view' : 'zoom out to project map'}
      onClick={onNavigate}
    >
      <svg width="14" height="14" viewBox="0 0 250 250" aria-hidden="true">
        <path
          d={returning ? 'M238 125 H12 M80 12 L12 125 L80 238' : 'M12 125 H238 M170 12 L238 125 L170 238'}
          fill="none"
          stroke="currentColor"
          strokeWidth="48"
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </svg>
      <span>{returning ? 'Return to document view' : 'zoom out to project map'}</span>
    </button>
  )
}
