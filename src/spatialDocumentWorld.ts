import { createShapeId, type Editor, type TLCamera, type TLShape, type TLShapeId } from 'tldraw'
import { wrapFleetLayoutAroundDocument } from './shapes/fleet-layout-wrap'
import { dispatchFleetHudWrap } from './wm/editor-host-bridge'
import { arrivalCameraX, arrivalReadingOffset, cameraYForReadingOffset, readingOffsetOf } from './readingPosition'
// @ts-ignore — vanilla JS module
import { horizontalSpatialDocumentPoint } from './spatial-document-layout.mjs'
import { deckPresentation, keepDeckPresentation, releaseDeckPresentation, type DeckPresentation } from './deckNavHandshake'

export const SPATIAL_MAP_ZOOM = 0.28
/** Distance between neighbouring documents. One screen at reading zoom is about
 *  1500 page px, and a minute of sustained panning covers roughly sixty of them,
 *  which is the separation Skip asked for. */
const WORLD_GAP = 90_000
/** Zoom-out steps below tldraw's own 0.05 floor. The Map has to frame a world
 *  scaled by WORLD_GAP, and tldraw clamps z to zoomSteps[0] — but when it
 *  clamps it DISCARDS the requested camera x/y for preserveFocalPoint, so a Map
 *  zoom under the floor does not land small, it lands somewhere else.
 *  The floor is the old 0.05 divided by the gap increase, 0.05 * 1400 / 90000,
 *  so the Map frames the same ~15 document-spacings it framed before. The
 *  intermediate steps continue tldraw's own 2-2.5x ladder, so reaching the world
 *  view is a normal sequence of zoom-outs rather than one 50x jump. */
export const SPATIAL_MAP_ZOOM_STEPS = [0.001, 0.002, 0.005, 0.01, 0.025]
export const SPATIAL_MAP_MIN_ZOOM = SPATIAL_MAP_ZOOM_STEPS[0]
/** Zoom at and below which a page renders its mid-level sketch instead of
 *  full content: structural, in place, clickable. Below SPATIAL_MAP_ZOOM the
 *  page is a placeholder and the world map carries the meaning. */
export const SPATIAL_MID_ZOOM = 0.5
export type SpatialLodLevel = 'full' | 'mid' | 'map'
export function spatialLodLevelForZoom(z: number): SpatialLodLevel {
  if (z <= SPATIAL_MAP_ZOOM) return 'map'
  if (z <= SPATIAL_MID_ZOOM) return 'mid'
  return 'full'
}
const DOCUMENT_W = 800
const DOCUMENT_H = 1200

type SavedSpatialMapView = { camera: TLCamera; sourceNodeId: string | null; presentation?: DeckPresentation | null }
const savedSpatialMapViews = new WeakMap<Editor, SavedSpatialMapView>()

type SpatialDocumentShape = TLShape & {
  x: number
  y: number
  props: TLShape['props'] & { w?: number; h?: number }
  meta: TLShape['meta'] & {
    temporaryMarkdownColumn?: boolean
    spatialWorldDocument?: boolean
    spatialWorldTitle?: string
    spatialWorldRoads?: SpatialWorldRoad[]
    sharedDocPath?: string
    materializedFile?: string
    authorId?: string
  }
}

export type SpatialWorldRoad = {
  sourceNodeId: string
  strength: number
  sourcePoint?: { x: number; y: number }
}

export type SpatialDocumentNode = {
  id: string
  bounds: { x: number; y: number; w: number; h: number }
  title: string
  shape?: SpatialDocumentShape
  documentRef: {
    id: string
    kind: 'primary' | 'materialized' | 'shared'
    path?: string
    authorId?: string
  }
}

export function spatialWorldBounds(nodes: SpatialDocumentNode[]) {
  if (nodes.length === 0) return null
  const x = Math.min(...nodes.map(node => node.bounds.x))
  const y = Math.min(...nodes.map(node => node.bounds.y))
  const right = Math.max(...nodes.map(node => node.bounds.x + node.bounds.w))
  const bottom = Math.max(...nodes.map(node => node.bounds.y + node.bounds.h))
  return { x, y, w: right - x, h: bottom - y }
}

export function zoomToSpatialWorld(
  editor: Editor,
  bounds: { x: number; y: number; w: number; h: number },
  anchorNode?: SpatialDocumentNode | null,
) {
  releaseDeckPresentation(editor)
  const viewport = editor.getViewportScreenBounds()
  const availableW = Math.max(1, viewport.w - 80)
  const availableH = Math.max(1, viewport.h - 80)
  const z = Math.max(SPATIAL_MAP_MIN_ZOOM, Math.min(
    SPATIAL_MAP_ZOOM * 0.9,
    availableW / Math.max(1, bounds.w),
    availableH / Math.max(1, bounds.h),
  ))
  // The world view frames the whole world, but it opens on the document you are
  // at: "the map should go where the fucking document goes … certainly shouldn't
  // be determined by where your fucking viewport is when you hit the button."
  const anchor = anchorNode?.bounds || bounds
  editor.setCamera({
    x: viewport.w / (2 * z) - (anchor.x + anchor.w / 2),
    y: 48 / z - anchor.y,
    z,
  }, { animation: { duration: 300 } })
}

export function saveSpatialMapView(editor: Editor, view: SavedSpatialMapView) {
  savedSpatialMapViews.set(editor, { ...view, presentation: deckPresentation(editor) })
}

export function getSavedSpatialMapView(editor: Editor): SavedSpatialMapView | undefined {
  return savedSpatialMapViews.get(editor)
}

export function clearSavedSpatialMapView(editor: Editor) {
  savedSpatialMapViews.delete(editor)
}

export function spatialMapActivationSource(
  editor: Editor,
  nodes: SpatialDocumentNode[],
): SpatialDocumentNode | null {
  const saved = getSavedSpatialMapView(editor)
  return (saved?.sourceNodeId && nodes.find(node => node.id === saved.sourceNodeId))
    || currentSpatialDocument(editor, nodes)
}

function overlapArea(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) {
  return Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
}

/** The document you are at: the one your viewport is over, or when the viewport
 *  is over none of them (the world view), the nearest. */
export function currentSpatialDocument(
  editor: Editor,
  nodes: SpatialDocumentNode[],
): SpatialDocumentNode | null {
  const viewport = editor.getViewportPageBounds()
  let best: SpatialDocumentNode | null = null
  let bestOverlap = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (const node of nodes) {
    const overlap = overlapArea(viewport, node.bounds)
    const distance = Math.hypot(
      viewport.center.x - (node.bounds.x + node.bounds.w / 2),
      viewport.center.y - (node.bounds.y + node.bounds.h / 2),
    )
    if (overlap > bestOverlap || (overlap === bestOverlap && distance < bestDistance)) {
      best = node
      bestOverlap = overlap
      bestDistance = distance
    }
  }
  return best
}

/**
 * Go to a document. Documents stay where they are; the camera moves, and the
 * layout you built is carried to the new document by the same rule — every
 * panel keeps the distance it had from the document's edges.
 *
 * The camera translates by the document offset rather than fitting the target,
 * so the new document arrives at the screen position the old one occupied and
 * the zoom you were reading at is the zoom you keep. The three moves — panels,
 * camera, HUD anchor — are one synchronous step; see the wrap handler in
 * FleetHUD for why the anchor is the third of them.
 *
 * Activating the document you are already at makes every offset zero, so this
 * does nothing. That is the rule applied, not a case it excludes.
 */
export function activateSpatialDocument(
  editor: Editor,
  source: SpatialDocumentNode,
  target: SpatialDocumentNode,
  camera: { x: number; y: number; z: number },
) {
  if (source.id !== target.id) releaseDeckPresentation(editor)
  const plan = wrapFleetLayoutAroundDocument(editor, source.bounds, target.bounds)
  editor.setCamera({ x: camera.x - plan.dx, y: camera.y - plan.dy, z: camera.z })
  // The anchor compensation exists to hold moved panels in place. Nothing
  // moved, nothing to compensate.
  if (plan.moves.length > 0) dispatchFleetHudWrap({ dx: plan.dx, dy: plan.dy })
}

/**
 * Open a document: go to it, and arrive where you were last reading it.
 *
 * The wrap rule above carries the camera's offset from the document you left,
 * which is right for the layout and wrong for the reading position — a long
 * document's offset lands you past the end of a short one. So the y is resolved
 * against the target instead of translated: your stored place in it, or its top
 * when you have not read it. The x translates while the source is on screen,
 * because the layout wrap is what keeps your panels where you put them; from
 * empty canvas there is no on-screen position to preserve, so the target
 * arrives centered instead of inheriting an off-screen one. The zoom always
 * carries over.
 *
 * This is the documents-panel and map gesture, deliberately not
 * `activateSpatialDocument` itself. Going back is not opening: the place stack
 * restores the camera it recorded, and the annotation viewer goes to bounds it
 * is already showing you. Both mean a specific camera, not a reading position.
 *
 * `readReadingPosition` returns the stored offset for the target, or null.
 * `writeReadingPosition` is handed the offset you are leaving the source at.
 */
export function openSpatialDocument(
  editor: Editor,
  source: SpatialDocumentNode,
  target: SpatialDocumentNode,
  camera: { x: number; y: number; z: number },
  positions: {
    read: (node: SpatialDocumentNode) => number | null
    write: (node: SpatialDocumentNode, offset: number) => void
  },
  returnPresentation?: DeckPresentation | null,
) {
  const plan = wrapFleetLayoutAroundDocument(editor, source.bounds, target.bounds)
  // Opening the document you are already at is the identity, the same way the
  // wrap rule makes it the identity: nothing is stored and nothing moves.
  const sameDocument = source.id === target.id
  if (!sameDocument) releaseDeckPresentation(editor)
  if (!sameDocument) positions.write(source, readingOffsetOf(camera, source.bounds))
  const arrival = sameDocument
    ? readingOffsetOf(camera, target.bounds)
    : arrivalReadingOffset(positions.read(target), camera.z)
  const nextY = cameraYForReadingOffset(arrival, target.bounds)
  // The x translates by the document offset so the target arrives where the
  // source was — but only when the source is actually on screen to arrive
  // from; from empty canvas the target arrives centered instead of
  // inheriting an off-screen position (see arrivalCameraX).
  const viewport = editor.getViewportPageBounds()
  const nextX = arrivalCameraX({
    cameraX: camera.x,
    planDx: plan.dx,
    sameDocument,
    sourceX: source.bounds.x,
    targetX: target.bounds.x,
    targetW: target.bounds.w,
    viewportX: viewport.x,
    viewportW: viewport.w,
  })
  editor.setCamera({ x: nextX, y: nextY, z: camera.z })
  if (sameDocument && returnPresentation) {
    keepDeckPresentation(editor, returnPresentation.shapeId, returnPresentation.ownerShapeId)
  }
  // The HUD anchor tracks the camera, not the panels — see the wrap handler in
  // FleetHUD, which shifts it by the same delta the camera moved. That delta is
  // no longer plan.dy, so it is measured rather than assumed; the x likewise
  // when the arrival centers instead of translating.
  if (plan.moves.length > 0) dispatchFleetHudWrap({ dx: camera.x - nextX, dy: camera.y - nextY })
}

export function focusSpatialDocument(editor: Editor, node: SpatialDocumentNode) {
  releaseDeckPresentation(editor)
  const viewport = editor.getViewportScreenBounds()
  const z = Math.max(0.1, Math.min(1, (viewport.w - 96) / Math.max(1, node.bounds.w)))
  editor.setCamera({
    x: viewport.w / (2 * z) - (node.bounds.x + node.bounds.w / 2),
    y: 48 / z - node.bounds.y,
    z,
  }, { animation: { duration: 300 } })
}

function stableHash(value: string) {
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function rawDocumentPage(value: TLShape): value is SpatialDocumentShape {
  const candidate = value as unknown as { type: string; props: { w?: unknown; h?: unknown } }
  if (candidate.type !== 'svg-page' && candidate.type !== 'html-page') return false
  const props = candidate.props
  return typeof props.w === 'number' && typeof props.h === 'number'
}

function shapeBounds(shape: SpatialDocumentShape) {
  return {
    x: shape.x,
    y: shape.y,
    w: Number(shape.props.w || DOCUMENT_W),
    h: Number(shape.props.h || DOCUMENT_H),
  }
}

function rectGap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), 0)
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h), 0)
  return Math.hypot(dx, dy)
}

export function spatialDocumentShapeId(identity: string): TLShapeId {
  return createShapeId(`spatial-document-${stableHash(identity).toString(36)}`)
}

export function spatialDocumentIdentity(
  title: string,
  url: string,
  meta: Record<string, unknown>,
) {
  const durableKey = meta.spatialWorldIdentity || meta.sharedDocPath || meta.materializedFile
  if (typeof durableKey === 'string' && durableKey) return durableKey
  const stableUrl = url.replace(/([?&])t=\d+(&|$)/, '$1').replace(/[?&]$/, '')
  return `${title}\0${stableUrl}`
}

export function findSpatialSourceShape(
  editor: Editor,
  excludedId?: TLShapeId,
): SpatialDocumentNode | null {
  const center = editor.getViewportPageBounds().center
  const candidates = spatialWorldDocuments(editor)
    .filter(node => node.shape?.id !== excludedId)
  let best: SpatialDocumentNode | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const node of candidates) {
    const bounds = node.bounds
    const distance = Math.hypot(
      center.x - (bounds.x + bounds.w / 2),
      center.y - (bounds.y + bounds.h / 2),
    )
    if (distance < bestDistance) {
      best = node
      bestDistance = distance
    }
  }
  return best
}

export function placeSpatialDocument(
  editor: Editor,
  identity: string,
  source: SpatialDocumentNode | null,
  size = { w: DOCUMENT_W, h: DOCUMENT_H },
  anchor?: { x: number; y: number },
) {
  // Every document on the canvas takes space, including one the map does not
  // list yet: a preview whose filing has not been confirmed has no page file,
  // and leaving it out put the next document exactly on top of it.
  const occupied = [
    ...spatialWorldDocuments(editor).map(node => node.bounds),
    ...editor.getCurrentPageShapes().filter(rawDocumentPage).filter(shape => shape.meta?.spatialWorldDocument).map(shapeBounds),
  ]
  const viewport = editor.getViewportPageBounds()
  const sourceAnchor = source && anchor
    ? {
        x: Math.max(source.bounds.x, Math.min(source.bounds.x + source.bounds.w, anchor.x)),
        y: Math.max(source.bounds.y, Math.min(source.bounds.y + source.bounds.h, anchor.y)),
      }
    : null
  const origin = sourceAnchor
    ? { x: sourceAnchor.x, y: sourceAnchor.y, w: 0, h: 0 }
    : source
      ? source.bounds
    : {
        x: (anchor?.x ?? viewport.center.x) - size.w / 2,
        y: (anchor?.y ?? viewport.center.y) - size.h / 2,
        w: size.w,
        h: size.h,
      }
  if (source) return horizontalSpatialDocumentPoint(source.bounds, occupied, size, WORLD_GAP)
  const originCenter = { x: origin.x + origin.w / 2, y: origin.y + origin.h / 2 }
  const startAngle = stableHash(identity) / 0xffffffff * Math.PI * 2
  // Clearance is measured from the origin's centre, so it has to clear the
  // origin's own half-extent as well as the new document's. Without the origin
  // term a wide or tall document gets its neighbour placed inside its own bounds.
  const horizontalClearance = origin.w / 2 + size.w / 2 + WORLD_GAP
  const verticalClearance = origin.h / 2 + size.h / 2 + WORLD_GAP
  let best = { x: origin.x + origin.w + WORLD_GAP, y: originCenter.y - size.h / 2 }
  let bestScore = Number.POSITIVE_INFINITY

  // This is an incremental force layout: the source attracts the new document,
  // every fixed document repels it, and only the new node moves. Once chosen,
  // the result is stored on the shape and is never recomputed.
  for (let ring = 1; ring <= 4; ring++) {
    for (let step = 0; step < 24; step++) {
      const angle = startAngle + step * Math.PI * 2 / 24
      const candidate = {
        x: originCenter.x + Math.cos(angle) * horizontalClearance * ring - size.w / 2,
        y: originCenter.y + Math.sin(angle) * verticalClearance * ring - size.h / 2,
        w: size.w,
        h: size.h,
      }
      let score = ring * ring * 10
      for (const other of occupied) {
        const gap = rectGap(candidate, other)
        // A full world gap is what makes these different places rather than
        // neighbouring tiles, so anything closer is rejected outright instead of
        // being weighed against the ring cost.
        if (gap < WORLD_GAP) {
          score = Number.POSITIVE_INFINITY
          break
        }
        const mass = Math.max(1, other.w * other.h / (DOCUMENT_W * DOCUMENT_H))
        score += mass * 50_000 / (gap * gap)
      }
      if (score < bestScore) {
        bestScore = score
        best = { x: candidate.x, y: candidate.y }
      }
    }
  }
  return best
}

function updateUnlocked(editor: Editor, shape: SpatialDocumentShape, meta: Record<string, unknown>) {
  const wasLocked = !!shape.isLocked
  if (wasLocked) editor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
  editor.updateShape({
    id: shape.id,
    type: shape.type,
    meta: { ...shape.meta, ...meta },
  } as Parameters<Editor['updateShape']>[0])
  if (wasLocked) editor.updateShape({ id: shape.id, type: shape.type, isLocked: true })
}

export function recordSpatialTraversal(
  editor: Editor,
  sourceShapeId: string | null,
  targetShapeId: TLShapeId,
) {
  if (!sourceShapeId || sourceShapeId === targetShapeId) return
  const target = editor.getShape(targetShapeId)
  if (!target || !rawDocumentPage(target)) return
  const existing = Array.isArray(target.meta?.spatialWorldRoads)
    ? target.meta.spatialWorldRoads as SpatialWorldRoad[]
    : []
  if (existing.some(road => road.sourceNodeId === sourceShapeId)) return
  const strength = 0.65 + (stableHash(`${sourceShapeId}\0${targetShapeId}`) % 25) / 100
  const source = spatialWorldDocuments(editor).find(node => node.id === sourceShapeId)
  const viewportCenter = editor.getViewportPageBounds().center
  const sourcePoint = source
    ? {
        x: Math.max(source.bounds.x, Math.min(source.bounds.x + source.bounds.w, viewportCenter.x)),
        y: Math.max(source.bounds.y, Math.min(source.bounds.y + source.bounds.h, viewportCenter.y)),
      }
    : undefined
  updateUnlocked(editor, target, {
    spatialWorldRoads: [...existing, { sourceNodeId: sourceShapeId, strength, sourcePoint }],
  })
}

export function recordSpatialTraversalToShape(editor: Editor, targetShapeId: TLShapeId) {
  const source = findSpatialSourceShape(editor, targetShapeId)
  recordSpatialTraversal(editor, source?.id || null, targetShapeId)
}

function currentProjectName() {
  if (typeof window === 'undefined') return 'document'
  return new URLSearchParams(window.location.search).get('project') || 'document'
}

export function spatialWorldDocuments(
  editor: Editor,
  projectName = currentProjectName(),
  primaryTitle = projectName,
): SpatialDocumentNode[] {
  const pages = editor.getCurrentPageShapes().filter(rawDocumentPage)
  const primaryPages = pages.filter(shape =>
    !shape.meta?.temporaryMarkdownColumn && !shape.meta?.spatialWorldDocument
  )
  const nodes: SpatialDocumentNode[] = []
  if (primaryPages.length > 0) {
    const bounds = primaryPages.map(shapeBounds)
    const x = Math.min(...bounds.map(bound => bound.x))
    const y = Math.min(...bounds.map(bound => bound.y))
    const right = Math.max(...bounds.map(bound => bound.x + bound.w))
    const bottom = Math.max(...bounds.map(bound => bound.y + bound.h))
    nodes.push({
      id: `spatial-primary:${projectName}`,
      bounds: { x, y, w: right - x, h: bottom - y },
      title: primaryTitle || projectName,
      documentRef: { id: `spatial-primary:${projectName}`, kind: 'primary' },
    })
  }
  for (const shape of pages) {
    if (!shape.meta?.spatialWorldDocument) continue
    const materializedFile = typeof shape.meta.materializedFile === 'string' ? shape.meta.materializedFile : null
    const sharedDocPath = typeof shape.meta.sharedDocPath === 'string' ? shape.meta.sharedDocPath : null
    if (!materializedFile && !sharedDocPath) continue
    nodes.push({
      id: shape.id,
      bounds: shapeBounds(shape),
      title: typeof shape.meta.spatialWorldTitle === 'string' ? shape.meta.spatialWorldTitle : 'Shared document',
      shape,
      documentRef: materializedFile
        ? { id: shape.id, kind: 'materialized', path: materializedFile }
        : {
            id: shape.id,
            kind: 'shared',
            path: sharedDocPath || undefined,
            authorId: typeof shape.meta.authorId === 'string' ? shape.meta.authorId : undefined,
          },
    })
  }
  return nodes
}
