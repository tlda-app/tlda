/**
 * FleetHUD — toggle pill in bottom-left that expands to a full-viewport
 * transparent overlay showing fleet shapes via CanvasClipPanel.
 *
 * The overlay covers the entire screen. Fleet shapes render at their canvas
 * positions mapped to screen via a camera with z=1. Horizontal position tracks
 * the main canvas (pans with the document); vertical position is fixed.
 * Pointer events pass through to the main canvas for non-fleet areas.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { react, useValue } from 'tldraw'
import type { Editor, TLShape, TLShapeId, TLViewportId } from 'tldraw'
import { CanvasClipPanel, syncCanvasClipPanelViewportCamera, type ClipBounds } from '../CanvasClipPanel'
import { maximizedFleetPanel } from '../shapes/fleet-maximize'
import { useFleetIdentity } from '../fleet-data-adapter'
import { FleetBasestarGlyph } from '../pills/FleetIconPill'
import { isPhoneFleetDefaultViewport } from '../pills/fleet-phone-default'
import {
  dismissFleetGuide,
  FLEET_AGENT_CHAT_DROP_EVENT,
  readFleetGuideState,
  startFleetGuide,
} from '../fleet/fleet-onboarding'
// @ts-ignore — vanilla JS module
import { getHumanId, getDeviceId, isDeviceReady, whenDeviceReady } from '../fleet/fleet-data.mjs'
import { getMyAnchorId, isMyFleetShape, isFleetShapeForOwnerKey, FLEET_INTERACTION_SHAPE_SELECTOR, FLEET_SHAPE_TYPES, adoptLegacyFleetShapes } from '../shapes/fleet-utils'
import {
  currentVisibleViewportSize,
  FLEET_HUD_DEFAULT_TOP_PAD_PX,
  FLEET_HUD_PHONE_DEFAULT_TOP_PAD_PX,
} from '../shapes/fleet-layout-sizing'
import { getLayoutReadabilityTokens } from '../readabilityProfile'
import { isDocumentPageShape, spatialDeckStripInView } from '../shapes/document-pages'
import { isDeckWritingShape } from '../loaders/deckWriting'
import { documentPageFlowAxis as documentFlowAxis, getFleetLayoutDocumentBounds } from '../shapes/fleet-layout-context'
import { isTwoMarginLayoutShape } from '../shapes/fleet-layout-plan'
import { crossAxis, type Axis } from '../shapes/document-flow-axis'
import { ANCHOR_RULES, hudAnyPanelOnScreen, readStoredAnchor, resolveAnchorAfterFlowFlip, shouldTrackDeckTops, type HudAnchorBounds } from './fleet-hud-anchor-rule'
import { fleetTouchGestureActiveRef, postTouchTelemetry, setTouchDiagStatus, useFleetGestures } from './useFleetGestures'
import { shouldRenderLockedFleetViewportShape } from './fleet-viewport-predicate'
import { SuggestionTip } from '../shapes/FleetChatShape'
import { shouldSuppressFleetGuide } from '../classroom/classroomSurface'
import { log } from '../logger'
import { cameraIsAppMade } from '../appCameraMoves'
import { computeFleetBoundsFromShapes, createFleetBoundsTracker, type FleetBoundsResult } from './fleet-bounds'
import { computeFleetHudDefaultAnchor, fleetHudNearMarginFarEdge, fleetHudAnchorForPersistence, rebaseFleetHudAnchorOnZoom, translateFleetHudAnchorForDocumentWrap, type FleetHudDefaultAnchor } from './fleet-hud-anchor'

function twoMarginHud(editor: Editor): boolean {
  return editor.getCurrentPageShapes().some(shape => isMyFleetShape(shape) && isTwoMarginLayoutShape(shape))
}

function fleetHudLayoutAxis(editor: Editor): Axis {
  return documentFlowAxis(editor)
}

function getDocumentPageBounds(editor: Editor) {
  return getFleetLayoutDocumentBounds(editor, twoMarginHud(editor) ? 'both-margins' : undefined)
}

/**
 * Is the HUD still reachable on the axis it is pinned to?
 *
 * The pinned axis is the flow axis: the HUD holds a position on screen there
 * while you move through the document, so losing it on that axis means the
 * anchor no longer describes anything and should be re-derived. Across the flow
 * it rides the document, so being off screen is just the document being scrolled
 * away and must NOT trigger a re-derive.
 */
function hudStillReachable(
  bounds: { x: number; y: number; w: number; h: number },
  anchor: { panOffset: number; cameraY: number },
  flowAxis: Axis,
): boolean {
  const near = flowAxis === 'x'
    ? bounds.x + anchor.panOffset
    : bounds.y + anchor.cameraY
  const far = near + (flowAxis === 'x' ? bounds.w : bounds.h)
  const screen = flowAxis === 'x' ? window.innerWidth : window.innerHeight
  return far > 0 && near < screen
}
import {
  configureFleetHudOverlayLayer,
  ensureFleetHudLayers,
  FLEET_HUD_OVERLAY_LAYER_ID,
  FLEET_HUD_VIEWPORT_ID,
  installFleetHudResizeCursor,
  projectFleetHudDocumentNearEdgeWithWM,
  readFleetHudOverlayLayer,
} from '../wm/fleet-hud-layer'
import type { FleetHudLayerState } from '../wm/fleet-hud-layer'
import { getEditorWMCore } from '../wm/editor-wm'
import { syncCanvasClipViewportCameraIfNeeded } from '../wm/canvas-clip-panel'
import { FLEET_HUD_RESET_EVENT, FLEET_HUD_TOGGLE_EVENT, FLEET_HUD_WRAP_EVENT, setHudEditor, type FleetHudWrapDetail } from '../wm/editor-host-bridge'
import { readFleetHudExpanded, resolveFleetHudToggle, writeFleetHudExpanded } from '../wm/fleet-hud-state'
import { probe } from '../perf-probe'
import {
  consumeFleetLayoutSelectionIntent,
  enterFleetLayoutMode,
  exitFleetLayoutMode,
  fleetLayoutActiveRef,
  isFleetLayoutInteractionActive,
  registerFleetLayoutViewportSync,
} from './fleet-layout-mode'
import './FleetHUD.css'

declare global {
  interface Window {
    __tlda_wm_hud__?: FleetHudLayerState
    __tldaFleetHudSuppressCameraTrackingUntil?: number
    __tldaCameraRestoredAt?: number
  }
}

function isDocumentCameraRestored(): boolean {
  return typeof window !== 'undefined' && !!window.__tldaCameraRestoredAt
}

/**
 * The placement rule a stored anchor was written under.
 *
 * An anchor is two numbers whose meaning comes entirely from the rule that
 * computed them. When that rule changes, the numbers do not become wrong-looking
 * — they stay perfectly readable and mean something else, which is worse. That is
 * how a layout ends up below the slide it should sit above.
 *
 * So the anchor says which rule wrote it, and one written under any other rule is
 * not a position and is ignored. Bump this whenever the placement rule changes.
 */
// The anchor rule and its two guards live in `fleet-hud-anchor-rule.ts` —
// pure, and importable without tldraw so the stored-anchor cases can be
// exercised rather than reasoned about.
const HUD_ANCHOR_METRIC_NS = 'fleet-hud-anchor'
const HUD_CAMERA_DIVERGENCE_PX = 8
const HUD_CAMERA_DIVERGENCE_Z = 0.001

type CameraLike = { x: number; y: number; z: number }

/** Whether a stored anchor is still a position. See `fleet-hud-anchor-rule.ts`
 *  for the two guards and why each is needed. */
const anchorMeta = readStoredAnchor

function saveAnchorOffsets(editor: Editor, panOffset: number, cameraY: number, flowAxis: Axis) {
  const t0 = probe.isEnabled('hud') ? performance.now() : 0
  const humanId = getHumanId()
  const deviceReady = isDeviceReady()
  const deviceId = getDeviceId()
  // Never persist a HUD anchor without a resolved identity — getMyAnchorId()
  // falls back to the bare `shape:fleet-hud-anchor` id, which becomes a global
  // orphan shared across users.
  if (!humanId || !deviceReady) {
    log.metric(HUD_ANCHOR_METRIC_NS, 'save skipped: identity/device not ready', {
      hasHumanId: !!humanId,
      deviceReady,
      deviceId,
      panOffset,
      cameraY,
    })
    return
  }
  // Never persist an anchor that leaves every panel outside the viewport —
  // in particular the saved anchor cannot move while no panel is inside it.
  // Navigation along the ride axis counts as a deliberate reposition and
  // would otherwise overwrite a good saved position with the displaced one:
  // the framed arrival persisted cameraY -39974.76 with the tallest panel
  // bottom at -9.76, because the padded fleet box still intersected. A
  // deliberate HUD placement is always made while looking at it, so an
  // off-screen save is never chosen. Panel collection is total (getFleetBounds
  // runs the same calls unguarded), so a failure here propagates rather than
  // silently saving. When no panel bounds are computable there is no verdict
  // and the save proceeds.
  const viewport = { w: window.innerWidth, h: window.innerHeight }
  const panels = ownedPanelBounds(editor)
  if (panels.length > 0 && !hudAnyPanelOnScreen({ panOffset, cameraY }, panels, viewport)) {
    log.metric(HUD_ANCHOR_METRIC_NS, 'save rejected: anchor leaves bounds off screen', {
      anchorId: getMyAnchorId(),
      panOffset,
      cameraY,
      flowAxis,
      panelCount: panels.length,
      viewport,
    })
    return
  }
  const anchorId = getMyAnchorId()
  // Pure UI bookkeeping — the anchor stores pan/camera offsets, not document
  // content. Keep it off the user's undo stack (run with history:'ignore').
  editor.run(() => {
    const existing = editor.getShape(anchorId as any)
    if (existing) {
      if (existing.isLocked) {
        editor.updateShape({ id: anchorId as any, type: 'geo', isLocked: false })
      }
      editor.updateShape({
        id: anchorId as any,
        type: 'geo',
        meta: { ...existing.meta, panOffset, cameraY, rule: ANCHOR_RULES[flowAxis], axis: flowAxis },
        isLocked: true,
      })
    } else {
      editor.createShape({
        id: anchorId as any,
        type: 'geo',
        x: 0, y: 0,
        opacity: 0,
        isLocked: true,
        props: { w: 1, h: 1, geo: 'rectangle' as const },
        meta: { panOffset, cameraY, rule: ANCHOR_RULES[flowAxis], axis: flowAxis },
      })
    }
  }, { history: 'ignore' })
  log.metric(HUD_ANCHOR_METRIC_NS, 'save', {
    anchorId,
    humanId,
    deviceReady,
    deviceId,
    panOffset,
    cameraY,
  })
  if (probe.isEnabled('hud')) {
    probe.record('hud', 'hud-save-anchor', performance.now() - t0, { panOffset, cameraY })
  }
}

function readAnchorShapeForTelemetry(
  editor: Editor,
  site: string,
  shouldLog: (signature: string) => boolean = () => true,
) {
  const humanId = getHumanId()
  const deviceReady = isDeviceReady()
  const deviceId = getDeviceId()
  const anchorId = getMyAnchorId()
  const anchor = editor.getShape(anchorId as TLShapeId)
  // Telemetry reports what is STORED, so it passes no axis: an anchor this
  // document can no longer interpret is exactly what you want to see in the
  // log, not something to filter out before writing it down.
  const saved = anchorMeta(anchor?.meta, null)
  const signature = JSON.stringify({
    site,
    anchorId,
    humanId: humanId || '',
    deviceReady,
    deviceId,
    found: !!anchor,
    saved,
  })
  if (shouldLog(signature)) log.metric(HUD_ANCHOR_METRIC_NS, 'read saved anchor', {
    site,
    anchorId,
    usedBareAnchorId: anchorId === 'shape:fleet-hud-anchor',
    hasHumanId: !!humanId,
    deviceReady,
    deviceId,
    found: !!anchor,
    saved,
  })
  return { anchor, saved }
}

function cameraDiff(a: CameraLike, b: CameraLike) {
  const dx = Math.abs(a.x - b.x)
  const dy = Math.abs(a.y - b.y)
  const dz = Math.abs(a.z - b.z)
  return { dx, dy, dz, maxPan: Math.max(dx, dy) }
}

interface FleetHUDProps {
  mainEditor: Editor
}

interface FleetHudAnchor {
  panOffset: number
  cameraY: number
}

/**
 * Repack remaining fleet shapes into a clean grid after a deletion.
 * Sorts shapes in reading order, computes a grid from the existing bounding
 * box, and resizes + repositions each shape to fill a cell.
 */
/** Anisotropic scale: normalize each shape's position and size relative to the
 *  current bounding box, then apply to the target bounding box. Preserves
 *  each shape's proportional position and size — no packing, no uniform cells. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function repackFleetShapes(editor: Editor, targetBounds?: { x: number; y: number; w: number; h: number }) {
  const shapes = editor.getCurrentPageShapes()
    .filter(isMyFleetShape)
  if (shapes.length === 0) return

  // Current bounding box
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const s of shapes) {
    const b = editor.getShapePageBounds(s.id)
    if (!b) continue
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.w)
    maxY = Math.max(maxY, b.y + b.h)
  }
  if (!isFinite(minX)) return

  const srcW = maxX - minX || 1
  const srcH = maxY - minY || 1
  const tgt = targetBounds || { x: minX, y: minY, w: srcW, h: srcH }

  const updates: any[] = []
  for (const s of shapes) {
    const b = editor.getShapePageBounds(s.id)
    if (!b) continue
    const relX = (b.x - minX) / srcW
    const relY = (b.y - minY) / srcH
    const relW = b.w / srcW
    const relH = b.h / srcH
    updates.push({
      id: s.id,
      type: s.type,
      x: tgt.x + relX * tgt.w,
      y: tgt.y + relY * tgt.h,
      props: { w: Math.round(relW * tgt.w), h: Math.round(relH * tgt.h) },
    })
  }

  editor.updateShapes(updates)
}

// Returns the page-space bounding box of all of MY fleet shapes, or null when
// there are none. A null return makes the HUD render nothing (FleetHUD `if
// (!fleetBounds) return null`), so a *transient* null — shapes present but their
// page bounds momentarily uncomputable mid-update — would blank/remount the whole
// HUD. We log both null reasons (kept permanently): they're the signal to look
// for if the fleet panels ever flash/blank. `fleet-hud` namespace; grep
// client.log for it.
function ownerFleetPredicate() {
  if (!isDeviceReady()) return () => false
  const humanId = getHumanId()
  const deviceId = getDeviceId()
  return (shape: any) => isFleetShapeForOwnerKey(shape, humanId, deviceId)
}

function logFleetBoundsResult(result: FleetBoundsResult): void {
  if (result.shapeCount === 0) {
    log.debug('fleet-hud', 'getFleetBounds → null: no fleet shapes on page', {})
    return
  }
  if (result.bounds) {
    if (result.noBounds.length > 0) {
      log.debug('fleet-hud', 'getFleetBounds ok; some shapes lacked bounds (excluded)', { noBounds: result.noBounds, shapeCount: result.shapeCount })
    }
    return
  }
  // Transient-null: shapes exist but NONE had computable page bounds this
  // frame. This is the dangerous case — it blanks/remounts the HUD. warn.
  log.warn('fleet-hud', 'getFleetBounds → null despite present shapes (uncomputable bounds — HUD will blank)', {
    shapeCount: result.shapeCount,
    shapes: result.shapeLabels,
    noBounds: result.noBounds,
  })
}

function getFleetBounds(editor: Editor): ClipBounds | null {
  const isMine = ownerFleetPredicate()
  const result = computeFleetBoundsFromShapes(
    editor.getCurrentPageShapes().filter(isMine),
    id => editor.getShapePageBounds(id as any),
  )
  logFleetBoundsResult(result)
  return result.bounds
}

// Per-panel page bounds for the viewport verdicts. The aggregated fleet box
// carries padding and spans document holes, so the verdicts test panels
// themselves (see `hudAnyPanelOnScreen`). An empty list means no verdict:
// callers proceed as they did before the guard existed.
function ownedPanelBounds(editor: Editor): HudAnchorBounds[] {
  const isMine = ownerFleetPredicate()
  const panels: HudAnchorBounds[] = []
  for (const shape of editor.getCurrentPageShapes().filter(isMine)) {
    const bounds = editor.getShapePageBounds(shape.id as any)
    if (bounds && bounds.w > 0 && bounds.h > 0) {
      panels.push({ x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h })
    }
  }
  return panels
}

function getFleetHudDiagnostic(editor: Editor) {
  const humanId = getHumanId()
  const deviceId = getDeviceId()
  const myAnchorId = getMyAnchorId()
  const shapes = editor.getCurrentPageShapes()
  const fleetShapes: any[] = []
  const sameUserOtherDevice: any[] = []
  const sameUserDevicesSet = new Set<string>()
  let myFleetShapeCount = 0
  let orphanFleetShapeCount = 0
  let sameUserAnchorCount = 0
  let docShapeCount = 0

  for (const s of shapes as any[]) {
    const type = s.type as string
    if (isDocumentPageShape(s)) docShapeCount += 1
    if (s.id === myAnchorId || String(s.id).startsWith(`shape:fleet-hud-anchor--${humanId?.replace('fleet:', '') || ''}--`)) {
      sameUserAnchorCount += 1
    }
    if (!FLEET_SHAPE_TYPES.has(type)) continue
    fleetShapes.push(s)
    if (isFleetShapeForOwnerKey(s, humanId, deviceId)) myFleetShapeCount += 1
    if (!s.props?.userId || !s.props?.deviceId) orphanFleetShapeCount += 1
    if (
      !!humanId &&
      s.props?.userId === humanId &&
      !!s.props?.deviceId &&
      s.props.deviceId !== deviceId
    ) {
      sameUserOtherDevice.push(s)
      sameUserDevicesSet.add(String(s.props.deviceId))
    }
  }
  return {
    humanId: humanId || '',
    deviceId: deviceId || '',
    myAnchorId,
    anchorExists: !!editor.getShape(myAnchorId as any),
    sameUserAnchorCount,
    totalFleetShapeCount: fleetShapes.length,
    myFleetShapeCount,
    sameUserOtherDeviceCount: sameUserOtherDevice.length,
    sameUserDevices: [...sameUserDevicesSet].sort(),
    orphanFleetShapeCount,
    docShapeCount,
  }
}

function FleetHudEmptyDiagnostic({
  diagnostic,
  onDismiss,
}: {
  diagnostic: ReturnType<typeof getFleetHudDiagnostic>
  onDismiss: () => void
}) {
  const devices = diagnostic.sameUserDevices.length > 0
    ? diagnostic.sameUserDevices.join(', ')
    : 'none'

  return (
    <div className="fleet-hud-diagnostic-wrap">
      <div className="fleet-hud-diagnostic" role="status" aria-live="polite">
        <button className="fleet-hud-guide-dismiss" type="button" onClick={onDismiss} aria-label="Dismiss fleet guide">×</button>
        <div className="fleet-hud-diagnostic-title">
          Set up your workspace
        </div>
        <div className="fleet-hud-diagnostic-body">
          <div className="fleet-hud-guide-step">
            <FleetBasestarGlyph size={28} />
            <p><strong>Drag left on the ship button</strong> in the bottom right, then release over a layout.</p>
          </div>
          <details className="fleet-hud-technical-details">
            <summary>Technical details</summary>
            <p>This browser's fleet panels are scoped to this identity and device.</p>
            <dl>
              <div><dt>identity</dt><dd>{diagnostic.humanId || 'unresolved'}</dd></div>
              <div><dt>device</dt><dd>{diagnostic.deviceId || 'unresolved'}</dd></div>
              <div><dt>owned fleet shapes</dt><dd>{diagnostic.myFleetShapeCount}</dd></div>
              <div><dt>same-user other-device shapes</dt><dd>{diagnostic.sameUserOtherDeviceCount}</dd></div>
              <div><dt>other devices</dt><dd>{devices}</dd></div>
              <div><dt>anchor exists</dt><dd>{diagnostic.anchorExists ? 'yes' : 'no'}</dd></div>
              <div><dt>same-user anchors</dt><dd>{diagnostic.sameUserAnchorCount}</dd></div>
              <div><dt>orphan fleet shapes</dt><dd>{diagnostic.orphanFleetShapeCount}</dd></div>
            </dl>
          </details>
        </div>
      </div>
    </div>
  )
}

export function FleetHUD({
  mainEditor,
}: FleetHUDProps) {
  const { id: identityId } = useFleetIdentity()
  const [deviceReady, setDeviceReady] = useState(isDeviceReady())
  const [expanded, setExpanded] = useState(readFleetHudExpanded)
  const [fleetBounds, setFleetBounds] = useState<ClipBounds | null>(() => identityId ? getFleetBounds(mainEditor) : null)
  // True once document page shapes are present — panOffset must not be computed before this.
  // On browser restore, fleet shapes may load before SVG pages, causing panOffset to use
  // the window.innerWidth/2 fallback and place fleet shapes inside the document text.
  const [docShapesReady, setDocShapesReady] = useState(() => {
    const s = mainEditor.getCurrentPageShapes()
    return s.some(isDocumentPageShape)
  })
  const hudRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)
  const overlayEditorRef = useRef<Editor | null>(null)
  const layoutStoreEditorRef = useRef<Editor | null>(null)
  const layoutStoreUnsubRef = useRef<(() => void) | null>(null)
  const viewportId = FLEET_HUD_VIEWPORT_ID
  const guideDeviceId = deviceReady ? getDeviceId() : ''
  const hudWm = useMemo(() => {
    const wm = getEditorWMCore(mainEditor)
    ensureFleetHudLayers(wm)
    return wm
  }, [mainEditor])

  useEffect(() => registerFleetLayoutViewportSync(mainEditor, () => {
    syncCanvasClipPanelViewportCamera(viewportId, readFleetHudOverlayLayer(hudWm).camera)
  }), [hudWm, mainEditor, viewportId])

  const reconcileLayoutActiveForSelection = useCallback((editor: Editor, selectedShapeIds: readonly TLShapeId[]) => {
    const selectedFleetIds = selectedShapeIds.filter(id => {
      const s = editor.getShape(id)
      return s && FLEET_SHAPE_TYPES.has(s.type as string)
    })
    const hasFleetSelected = selectedFleetIds.length > 0
    const hasLayoutIntent = consumeFleetLayoutSelectionIntent(selectedFleetIds)
    if (hasFleetSelected && (fleetLayoutActiveRef.current || hasLayoutIntent)) {
      // Selection handles are rendered by the viewport overlay canvas, while
      // fleet panels use the imperatively updated HTML layer. Reconcile the
      // viewport camera before layout mode exposes the handles so both layers
      // enter the mode on the same transform instead of snapping together on
      // the next camera frame.
      syncCanvasClipPanelViewportCamera(viewportId, readFleetHudOverlayLayer(hudWm).camera)
      enterFleetLayoutMode()
    } else if (hasFleetSelected) {
      document.body.classList.remove('fleet-hud-fleet-selected')
    } else if (!isFleetLayoutInteractionActive(editor)) {
      exitFleetLayoutMode()
    }
  }, [hudWm, viewportId])

  const reconcileLayoutActive = useCallback((editor: Editor) => {
    reconcileLayoutActiveForSelection(editor, editor.getSelectedShapeIds())
  }, [reconcileLayoutActiveForSelection])

  const attachLayoutStoreListener = useCallback((editor: Editor) => {
    if (layoutStoreEditorRef.current === editor) return
    layoutStoreUnsubRef.current?.()
    layoutStoreEditorRef.current = editor
    layoutStoreUnsubRef.current = editor.store.listen(({ changes }) => {
      for (const [, next] of Object.values(changes.updated)) {
        if (next.typeName === 'instance_page_state' && 'selectedShapeIds' in next) {
          reconcileLayoutActiveForSelection(editor, next.selectedShapeIds)
          return
        }
        if (next.typeName === 'instance' && 'brush' in next && next.brush === null) {
          requestAnimationFrame(() => reconcileLayoutActive(editor))
          return
        }
      }
    }, { scope: 'session', source: 'all' })
    reconcileLayoutActive(editor)
  }, [reconcileLayoutActive, reconcileLayoutActiveForSelection])

  useEffect(() => {
    return () => {
      layoutStoreUnsubRef.current?.()
      layoutStoreUnsubRef.current = null
      layoutStoreEditorRef.current = null
    }
  }, [])
  const hudAnchorRef = useRef<FleetHudAnchor | null>(null)
  const lastHudFlowAxisRef = useRef<Axis | null>(null)
  // Crossing between preview and writing arrangements must run the anchor
  // transition even when no document or fleet shape changed.
  const renderFlowAxis = useValue('fleet-hud-flow-axis', () => fleetHudLayoutAxis(mainEditor), [mainEditor])
  // True once the held anchor is his position (saved restore, adopted stored,
  // deliberate pan) rather than a derived default. Distinct from userPannedRef,
  // which arms the heals: a mount-restored anchor must heal (userPanned false)
  // and must not be re-derived (positioned true).
  const hudAnchorPositionedRef = useRef(false)
  const hudBaseCameraRef = useRef<{ x: number; y: number; z: number }>(mainEditor.getCamera())
  const [cameraReady, setCameraReady] = useState(isDocumentCameraRestored)
  const [guideActive, setGuideActive] = useState(false)
  const lastHudDiagSigRef = useRef('')
  const lastHudAnchorStateSigRef = useRef('')
  const hudCameraDivergedRef = useRef(false)
  const fleetBoundsTrackerRef = useRef<ReturnType<typeof createFleetBoundsTracker<any>> | null>(null)
  const gesturesEnabled = expanded && !!fleetBounds && docShapesReady && cameraReady

  // Both helpers live outside the sampler below so that block stays plain
  // JavaScript: `tests/fleet-hud-panel-visibility.test.mjs` compiles the
  // production source of it verbatim into React's lifecycle, and a type
  // annotation inside it would not run there.
  const readHudViewportCamera = (): CameraLike | null => {
    try { return mainEditor.getViewport(viewportId as TLViewportId).camera } catch { return null }
  }
  const hudFinite = (value: number | null | undefined) => (
    typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
  )
  const hudFine = (value: number | null | undefined) => (
    typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10000) / 10000 : null
  )
  // Pan components round to whole pixels; the zoom keeps four decimals, because
  // rounding it reports every camera as z:1 and the zoom is half of what a
  // displacement means.
  const hudCameraSample = (camera: CameraLike | null) => (camera ? {
    x: hudFinite(camera.x), y: hudFinite(camera.y), z: hudFine(camera.z),
  } : null)
  // The numbers out of the layer's computed transform, not a matrix string: the
  // point is to compare what the layer is painted at against the two cameras,
  // and `matrix(a,b,c,d,e,f)` / `matrix3d(...)` carry that as scale and translate.
  const hudLayerTransform = (value: string | null) => {
    if (!value || value === 'none') return null
    const parts = value.slice(value.indexOf('(') + 1, -1).split(',').map(part => Number(part.trim()))
    if (parts.some(part => !Number.isFinite(part))) return null
    if (value.startsWith('matrix3d') && parts.length === 16) {
      return { scale: hudFine(parts[0]), x: hudFinite(parts[12]), y: hudFinite(parts[13]) }
    }
    if (parts.length === 6) return { scale: hudFine(parts[0]), x: hudFinite(parts[4]), y: hudFinite(parts[5]) }
    return null
  }
  // WHETHER THE PANELS ARE ON THE SCREEN, ON A CLOCK OF ITS OWN.
  //
  // The other HUD instruments sample on triggers that stay true when the HUD is
  // reported missing -- the committed-root record fires on gate transitions, the
  // `fleet-hud-anchor` detector only re-evaluates when the main camera moves --
  // so none of them can say whether the panels were on the screen. This asks
  // that, on its own interval, alongside both cameras and the painted
  // transform, so a stale viewport record and an actual displacement are
  // distinguishable in one sample rather than inferred from two instruments.
  //
  // It writes a line only when the semantics change, so a pan writes nothing.
  const lastHudVisibilityRef = useRef('')
  useEffect(() => {
    if (!expanded) return
    const MAX_PANELS = 12
    const sample = () => {
      if (document.hidden) return
      const root = hudRef.current
      // Top-level panels only. Every shape node carries `data-shape-id`, and a
      // panel can contain more of them (a document page inside one), so a flat
      // query counts one panel several times and the visible count stops
      // meaning anything. Keep nodes that are not inside another shape node.
      const all = root ? [...root.querySelectorAll('[data-shape-id]')] : []
      const top = all.filter(node => !node.parentElement?.closest('[data-shape-id]'))
      const panels = top.slice(0, MAX_PANELS)
      const rects = []
      let onScreen = 0
      for (const panel of panels) {
        const rect = panel.getBoundingClientRect()
        const visible = rect.width > 0 && rect.height > 0
          && rect.left < window.innerWidth && rect.top < window.innerHeight
          && rect.right > 0 && rect.bottom > 0
        if (visible) onScreen += 1
        // Bounded: at most MAX_PANELS entries of four rounded numbers, so the
        // intersection verdict can be read back rather than taken on trust.
        rects.push({ x: hudFinite(rect.left), y: hudFinite(rect.top), w: hudFinite(rect.width), h: hudFinite(rect.height), on: visible })
      }
      const expectedCamera = readFleetHudOverlayLayer(hudWm).camera
      const actualCamera = readHudViewportCamera()
      const comparable = !!actualCamera
        && [actualCamera.x, actualCamera.y, actualCamera.z, expectedCamera.x, expectedCamera.y, expectedCamera.z].every(Number.isFinite)
      const gap = comparable && actualCamera
        ? Math.max(Math.abs(actualCamera.x - expectedCamera.x), Math.abs(actualCamera.y - expectedCamera.y))
        : null
      const gapZ = comparable && actualCamera ? Math.abs(actualCamera.z - expectedCamera.z) : null
      // Zoom counts. The anchor detector next door treats dz past its own
      // threshold as divergence, and a zoom-only mismatch displaces every panel
      // just as thoroughly as a pan one. A missing or non-finite camera is
      // unknown, not "fine".
      const mismatch = gap === null || gapZ === null
        ? null
        : gap > HUD_CAMERA_DIVERGENCE_PX || gapZ > HUD_CAMERA_DIVERGENCE_Z
      // The layer `applyViewportCameraToDom` writes, not the root: the root is
      // untransformed, so reading it cannot tell a stale viewport record from a
      // correctly painted layer.
      const layer = root ? root.querySelector('.tl-html-layer.tl-shapes') : null
      const layerTransform = hudLayerTransform(layer ? getComputedStyle(layer).transform : null)
      const state = {
        rootPresent: !!root,
        panels: panels.length,
        panelsTotal: top.length,
        panelsTruncated: top.length > panels.length,
        onScreen,
        rects,
        cameraGapPx: hudFinite(gap),
        cameraGapZ: hudFine(gapZ),
        cameraMismatch: mismatch,
        expectedCamera: hudCameraSample(expectedCamera),
        actualCamera: hudCameraSample(actualCamera),
        layerPresent: !!layer,
        layerTransform,
      }
      // Presence, counts and the threshold verdict only. Camera pixels and rect
      // coordinates are reported but kept out of the signature, or a pan would
      // write a line every second.
      const signature = [state.rootPresent, state.panels, state.panelsTotal, state.onScreen, state.cameraMismatch, state.layerPresent].join('|')
      if (signature === lastHudVisibilityRef.current) return
      lastHudVisibilityRef.current = signature
      // `log.metric` is the only sink here, on purpose. The live-performance
      // probe's `recordEvent` posts immediately (`postLivePerf` in
      // src/livePerfProbe.ts), so calling it per transition would upload from
      // this timer; `log.metric` enqueues into the batched, queue-capped sink.
      log.metric('fleet-hud', 'HUD panel visibility', state)
    }
    sample()
    const timer = window.setInterval(sample, 1000)
    const onVisibility = () => { if (!document.hidden) sample() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [expanded, hudWm, mainEditor, viewportId])

  // A missing overlay is different from empty chat rows. Record committed root
  // transitions immediately: the ten-second sampler can miss the whole outage.
  // This observes the existing gates; it does not retain a HUD across an owner,
  // page, or intentional visibility change.
  const lastHudRenderStateRef = useRef('')
  useLayoutEffect(() => {
    const state = {
      mounted: !!hudRef.current,
      expanded,
      hasBounds: !!fleetBounds,
      docShapesReady,
      cameraReady,
      hasAnchor: !!hudAnchorRef.current,
      deviceReady,
      hasIdentity: !!identityId,
    }
    const signature = JSON.stringify(state)
    if (signature === lastHudRenderStateRef.current) return
    lastHudRenderStateRef.current = signature
    log.metric('fleet-hud', 'committed HUD root state', state)
    window.__livePerfProbe?.recordEvent('hud-root-state', state)
  })
  // Layout cleanup also observes a parent removing this entire component, before
  // passive cleanup can stop the document's live-performance probe.
  useLayoutEffect(() => () => {
    log.metric('fleet-hud', 'HUD component unmounted', {})
    window.__livePerfProbe?.recordEvent('hud-component-unmounted')
  }, [])

  useEffect(() => {
    if (!identityId || !guideDeviceId) {
      setGuideActive(false)
      return
    }
    // The classroom has no agent chat, so the fleet onboarding guide — whose
    // whole subject is fleet layout and agent chat — never runs on a classroom
    // route. Read, not written back: suppressing here must not mark the same
    // identity's workshop guide 'done'.
    if (shouldSuppressFleetGuide()) {
      setGuideActive(false)
      return
    }
    const state = readFleetGuideState(identityId, guideDeviceId)
    if (state === 'active') {
      setGuideActive(true)
      return
    }
    if (state === 'not-started' && !fleetBounds && docShapesReady && cameraReady) {
      startFleetGuide(identityId, guideDeviceId)
      setGuideActive(true)
      return
    }
    setGuideActive(false)
  }, [cameraReady, docShapesReady, fleetBounds, guideDeviceId, identityId])

  useEffect(() => {
    const onAgentChatDrop = () => setGuideActive(false)
    window.addEventListener(FLEET_AGENT_CHAT_DROP_EVENT, onAgentChatDrop)
    return () => window.removeEventListener(FLEET_AGENT_CHAT_DROP_EVENT, onAgentChatDrop)
  }, [])

  const dismissGuide = useCallback(() => {
    dismissFleetGuide(identityId || '', guideDeviceId)
    setGuideActive(false)
  }, [guideDeviceId, identityId])

  useEffect(() => {
    if (isDocumentCameraRestored()) {
      setCameraReady(true)
      return
    }
    const onCameraRestored = () => setCameraReady(true)
    window.addEventListener('camera-restored', onCameraRestored)
    return () => window.removeEventListener('camera-restored', onCameraRestored)
  }, [])

  const logHudAnchorStateChange = useCallback((site: string, flowAxis: Axis | null) => {
    const humanId = getHumanId()
    const ready = isDeviceReady()
    const deviceId = getDeviceId()
    const signature = JSON.stringify({
      hasHumanId: !!humanId,
      deviceReady: ready,
      deviceId,
      docShapesReady,
      flowAxis,
    })
    if (signature === lastHudAnchorStateSigRef.current) return
    lastHudAnchorStateSigRef.current = signature
    log.metric(HUD_ANCHOR_METRIC_NS, 'state changed', {
      site,
      hasHumanId: !!humanId,
      deviceReady: ready,
      deviceId,
      docShapesReady,
      flowAxis,
    })
  }, [docShapesReady])

  useEffect(() => {
    logHudAnchorStateChange('hud-state-effect', docShapesReady ? fleetHudLayoutAxis(mainEditor) : null)
  }, [docShapesReady, identityId, deviceReady, mainEditor, logHudAnchorStateChange])

  useEffect(() => {
    const isDocumentPageRecord = (record: any) => record?.typeName === 'shape' && isDocumentPageShape(record)
    return mainEditor.store.listen(({ changes }) => {
      const pageChanged =
        Object.values(changes.added).some(isDocumentPageRecord) ||
        Object.values(changes.removed).some(isDocumentPageRecord) ||
        Object.values(changes.updated).some(([from, to]: any) => isDocumentPageRecord(from) || isDocumentPageRecord(to))
      if (!pageChanged) return
      logHudAnchorStateChange('document-page-change', fleetHudLayoutAxis(mainEditor))
    }, { source: 'all', scope: 'document' })
  }, [mainEditor, logHudAnchorStateChange])

  useEffect(() => {
    if (deviceReady) return
    let cancelled = false
    whenDeviceReady().then(() => { if (!cancelled) setDeviceReady(true) })
    return () => { cancelled = true }
  }, [deviceReady])

  const applyHudAnchor = useCallback((anchor: FleetHudAnchor, options: { resetBaseCamera?: boolean; syncViewport?: boolean } = {}) => {
    hudAnchorRef.current = anchor
    if (options.resetBaseCamera !== false) hudBaseCameraRef.current = mainEditor.getCamera()
    configureFleetHudOverlayLayer(hudWm, {
      flowAxis: fleetHudLayoutAxis(mainEditor),
      panOffset: anchor.panOffset,
      cameraY: anchor.cameraY,
      mainCamera: mainEditor.getCamera(),
      baseCamera: hudBaseCameraRef.current,
    })
    if (options.syncViewport !== false) {
      syncCanvasClipPanelViewportCamera(viewportId, readFleetHudOverlayLayer(hudWm).camera)
    }
  }, [hudWm, mainEditor, viewportId])

  const readHudCameraAnchor = useCallback((): FleetHudAnchor | null => {
    const anchor = hudAnchorRef.current
    if (!anchor) return null
    const overlay = readFleetHudOverlayLayer(hudWm)
    return { panOffset: overlay.camera.x, cameraY: overlay.camera.y }
  }, [hudWm])

  const resetFleetBoundsTracker = useCallback((): ClipBounds | null => {
    const tracker = createFleetBoundsTracker<any>({
      isFleetShape: ownerFleetPredicate(),
      getShapePageBounds: id => mainEditor.getShapePageBounds(id as any),
    })
    const result = tracker.reset(mainEditor.getCurrentPageShapes() as any[])
    fleetBoundsTrackerRef.current = tracker
    logFleetBoundsResult(result)
    return result.bounds
  }, [mainEditor])

  const readMaintainedFleetBounds = useCallback((): ClipBounds | null => {
    const result = fleetBoundsTrackerRef.current?.getResult()
    if (result) return result.bounds
    return resetFleetBoundsTracker()
  }, [resetFleetBoundsTracker])

  // Assemble the default anchor's inputs in one place: several call sites need
  // the same projection of the document's near edge.
  const defaultAnchorForBounds = useCallback((bounds: ClipBounds): FleetHudDefaultAnchor | null => {
    const docBounds = getDocumentPageBounds(mainEditor)
    if (!docBounds || !isFinite(docBounds.minLeft) || !isFinite(docBounds.minTop)) return null
    const vp = currentVisibleViewportSize() ?? mainEditor.getViewportScreenBounds()
    const ownedFleetShapes = mainEditor.getCurrentPageShapes().filter(isMyFleetShape)
    const isPhoneDefaultLayout = ownedFleetShapes.length === 1 &&
      String(ownedFleetShapes[0].type) === 'fleet-chat' &&
      isPhoneFleetDefaultViewport({
        width: vp.w,
        height: vp.h,
        pointerCoarse: window.matchMedia?.('(pointer: coarse)').matches || false,
        maxTouchPoints: navigator.maxTouchPoints || 0,
      })
    const flowAxis = fleetHudLayoutAxis(mainEditor)
    const marginAxis = crossAxis(flowAxis)
    const docNear = marginAxis === 'x' ? docBounds.minLeft : docBounds.minTop
    // The near margin is the shapes between the document and the edge the HUD is
    // anchored to: those whose far edge is at or before the document's near edge.
    // Anchor on the furthest of them. For every layout that lives in one margin
    // this is the same edge the whole bounding box gives, so they do not move;
    // for both-margins it excludes the far-margin source editor, which is the bug.
    const nearMarginFarEdge = fleetHudNearMarginFarEdge(ownedFleetShapes.flatMap(shape => {
      const shapeBounds = mainEditor.getShapePageBounds(shape.id)
      if (!shapeBounds) return []
      return [{
        bounds: shapeBounds,
        offset: shape.meta?.fleetLayoutOffset as { x: number; y: number } | undefined,
      }]
    }), docNear, marginAxis)
    return computeFleetHudDefaultAnchor({
      bounds,
      nearMarginFarEdge,
      docNearScreen: projectFleetHudDocumentNearEdgeWithWM(hudWm, mainEditor, docNear, marginAxis),
      flowAxis,
      screenPad: isPhoneDefaultLayout
        ? FLEET_HUD_PHONE_DEFAULT_TOP_PAD_PX
        : FLEET_HUD_DEFAULT_TOP_PAD_PX,
      marginGap: getLayoutReadabilityTokens(vp).marginGap,
    })
  }, [hudWm, mainEditor])

  // A stored anchor is a position the user chose, and it is restored as-is.
  //
  // It cannot outlive the rule that produced it, because Skip's other rule
  // handles that: "at the moment you instantiate default layout, you wipe any
  // information about layout that exists." _createFleetLayoutInner deletes the
  // anchor shape when it lays a default out, so a stored anchor is always one
  // made under the current rule. An earlier version of this file special-cased
  // the restore to work around an anchor written under an older meaning; that
  // was compensating in one orientation for something the wipe already covers
  // in all of them.

  useEffect(() => {
    if (!identityId) return
    let cancelled = false
    // Claim any pre-(identity,device) fleet shapes for this device BEFORE
    // computing bounds, else the device-scoped isMyFleetShape would orphan a
    // user's existing hand-built layout on first load after the upgrade.
    whenDeviceReady().then(async () => {
      if (cancelled) return
      await adoptLegacyFleetShapes(mainEditor)
      if (cancelled) return
      setFleetBounds(resetFleetBoundsTracker())
    })
    return () => { cancelled = true }
  }, [identityId, mainEditor, resetFleetBoundsTracker, deviceReady])

  useEffect(() => {
    const shapes = mainEditor.getCurrentPageShapes()
    const fleetShapes = shapes.filter(isMyFleetShape)
    const docShapes = shapes.filter(isDocumentPageShape)
    const state = {
      expanded,
      hasIdentity: !!identityId,
      hasFleetBounds: !!fleetBounds,
      gesturesEnabled,
      fleetGesturesOptIn: true,
      fleetBounds,
      docShapesReady,
      shapeCount: shapes.length,
      myFleetShapeCount: fleetShapes.length,
      docShapeCount: docShapes.length,
      hasHudRef: !!hudRef.current,
      hasOverlayEditor: !!overlayEditorRef.current,
      localExpanded: readFleetHudExpanded() ? '1' : '0',
      localGestures: null,
    }
    const sig = JSON.stringify({
      expanded: state.expanded,
      hasIdentity: state.hasIdentity,
      hasFleetBounds: state.hasFleetBounds,
      gesturesEnabled: state.gesturesEnabled,
      fleetGesturesOptIn: state.fleetGesturesOptIn,
      docShapesReady: state.docShapesReady,
      myFleetShapeCount: state.myFleetShapeCount,
      docShapeCount: state.docShapeCount,
      hasHudRef: state.hasHudRef,
      hasOverlayEditor: state.hasOverlayEditor,
      localExpanded: state.localExpanded,
      localGestures: state.localGestures,
    })
    if (sig === lastHudDiagSigRef.current) return
    lastHudDiagSigRef.current = sig
    setTouchDiagStatus('fleet hud state', state)
    postTouchTelemetry('fleet hud state', state)
  }, [mainEditor, expanded, identityId, fleetBounds, docShapesReady, gesturesEnabled])

  // Touch gesture vocabulary on the HUD (move/resize shapes, pass-through pan/zoom).
  useFleetGestures({ hudRef, overlayEditorRef, mainEditor, expanded: gesturesEnabled, viewportId })

  useEffect(() => {
    const shapes = mainEditor.getCurrentPageShapes()
    const fleetShapes = shapes.filter(isMyFleetShape)
    const docShapes = shapes.filter(isDocumentPageShape)
    log.debug('fleet-gesture', 'fleet hud load state', {
      expanded,
      hasIdentity: !!identityId,
      hasFleetBounds: !!fleetBounds,
      gesturesEnabled,
      fleetBounds,
      docShapesReady,
      shapeCount: shapes.length,
      myFleetShapeCount: fleetShapes.length,
      docShapeCount: docShapes.length,
      hudAnchor: readHudCameraAnchor(),
      mainCamera: mainEditor.getCamera(),
      devicePixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio : null,
      visualViewport: typeof window !== 'undefined' && window.visualViewport
        ? {
            width: window.visualViewport.width,
            height: window.visualViewport.height,
            scale: window.visualViewport.scale,
            offsetLeft: window.visualViewport.offsetLeft,
            offsetTop: window.visualViewport.offsetTop,
          }
        : null,
    })
  }, [mainEditor, expanded, identityId, fleetBounds, docShapesReady, gesturesEnabled])

  // Track whether any fleet shapes are selected in the HUD editor (layout mode).
  // When active, the HUD canvas gets pointer-events: auto so drag-box select works.
  // Toggled via CSS class on the wrap div — see .fleet-hud-wrap.hud-layout-active in FleetHUD.css.

  // Camera anchor: initialized once on first expand, then held as the overlay
  // transform in the long-lived WMCore. X tracks the main-camera layer through
  // recursive composition; Y is pinned by the overlay policy. Persisted via an
  // invisible anchor shape in Yjs (survives across sessions/devices).
  const TOP_PAD = FLEET_HUD_DEFAULT_TOP_PAD_PX
  const ignoreSavedAnchorRef = useRef(false)
  const lastAnchorReadMetricRef = useRef('')
  // True once the user has deliberately panned this session. Guards the
  // adopt-anchor-on-late-arrival listener so a late-syncing anchor can't
  // snap the HUD back after the user has intentionally moved it.
  const userPannedRef = useRef(false)
  if (cameraReady && !ignoreSavedAnchorRef.current && hudAnchorRef.current === null) {
    const { saved } = readAnchorShapeForTelemetry(mainEditor, 'render-initial-saved-anchor', signature => {
      if (signature === lastAnchorReadMetricRef.current) return false
      lastAnchorReadMetricRef.current = signature
      return true
    })
    if (saved) {
      // Cold mount onto a deck with a chapter-written anchor: the saved values
      // were derived under the other axis and are not a position here. Adopt
      // only when written under the live flow; otherwise fall through to the
      // default below.
      const anchored = readStoredAnchor(
        mainEditor.getShape(getMyAnchorId() as TLShapeId)?.meta,
        fleetHudLayoutAxis(mainEditor),
      )
      if (anchored) {
        // A stored anchor that maps the current fleet box fully outside the
        // viewport while a fresh default would be on is the stuck state, not
        // a position: skip it and fall through to the default below. When
        // both are off (the document leaves no room) the stored tuning is
        // kept. Without bounds there is no verdict, so the anchor applies
        // provisionally and the heals below re-check once bounds load.
        const viewport = { w: window.innerWidth, h: window.innerHeight }
        let applyStored = true
        const panels = ownedPanelBounds(mainEditor)
        if (panels.length > 0 && !hudAnyPanelOnScreen(anchored, panels, viewport)) {
          const fresh = fleetBounds ? defaultAnchorForBounds(fleetBounds) : null
          if (fresh && hudAnyPanelOnScreen(fresh, panels, viewport)) {
            applyStored = false
            log.metric(HUD_ANCHOR_METRIC_NS, 'restore rejected: stored anchor leaves bounds off screen', {
              site: 'render-initial',
              panOffset: anchored.panOffset,
              cameraY: anchored.cameraY,
              bounds: fleetBounds,
              viewport,
            })
          }
        }
        if (applyStored) {
          applyHudAnchor(anchored, { syncViewport: false })
          hudAnchorPositionedRef.current = true
        }
      }
    }
  }
  const activeTopPad = TOP_PAD

  const recenterHudForBounds = useCallback((bounds: ClipBounds | null): boolean => {
    if (!bounds || !docShapesReady || !cameraReady) return false
    const anchor = defaultAnchorForBounds(bounds)
    if (!anchor) return false
    applyHudAnchor(anchor, { syncViewport: false })
    userPannedRef.current = false
    hudAnchorPositionedRef.current = false
    return true
  }, [applyHudAnchor, cameraReady, defaultAnchorForBounds, docShapesReady])

  useEffect(() => {
    if (!identityId || !deviceReady || !docShapesReady || fleetBounds) return
    let cancelled = false
    const delays = [0, 80, 240, 600, 1200]
    const timers = delays.map(delay => window.setTimeout(() => {
      if (cancelled) return
      const nextBounds = resetFleetBoundsTracker()
      if (!nextBounds) return
      recenterHudForBounds(nextBounds)
      setFleetBounds(nextBounds)
    }, delay))
    return () => {
      cancelled = true
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [deviceReady, docShapesReady, fleetBounds, identityId, recenterHudForBounds, resetFleetBoundsTracker])

  // Reactively update fleet bounds when shapes change.
  //
  // Position updates: freeze during USER drag (so the auto-zoom panel doesn't
  // thrash mid-resize), recalculate on pointerup. Updates from remote sync
  // (Yjs from another tab or the server) recalculate IMMEDIATELY — those
  // aren't drags and deferring them caused a nasty bug where the HUD would
  // appear to "spontaneously zoom" minutes later when the user happened to
  // click anywhere on the page (which fired the deferred handler).
  useEffect(() => {
    setFleetBounds(resetFleetBoundsTracker())
    let panelMovedByUser = false

    const unsub = mainEditor.store.listen(({ changes }) => {
      // The quiet view temporarily resizes one shared shape. Its geometry
      // must not reposition the normal HUD; restoring it updates bounds again.
      const maximizedId = maximizedFleetPanel.get()?.id
      if (maximizedId && !Object.keys(changes.added).length && !Object.keys(changes.removed).length &&
        Object.values(changes.updated).every(([, to]) => to.id === maximizedId)) return
      const humanId = getHumanId()
      const deviceId = getDeviceId()
      const isFleetChange = (record: any) =>
        record.typeName === 'shape' && isFleetShapeForOwnerKey(record, humanId, deviceId)
      // Immediate: add/remove always recalculates
      const hasAddition = Object.values(changes.added).some(isFleetChange)
      const hasRemoval = Object.values(changes.removed).some(isFleetChange)
      const hasAddOrRemove = hasAddition || hasRemoval

      if (hasAddOrRemove) {
        const t0 = probe.isEnabled('hud') ? performance.now() : 0
        log.debug('fleet-hud', 'bounds recompute (fleet shape add/remove)', {
          added: Object.values(changes.added).filter(isFleetChange).map((r: any) => `${r.type}:${r.id}`),
          removed: Object.values(changes.removed).filter(isFleetChange).map((r: any) => `${r.type}:${r.id}`),
        })
        draggingRef.current = false
        const result = fleetBoundsTrackerRef.current?.applyChanges(changes)
        if (result) logFleetBoundsResult(result)
        setFleetBounds(result?.bounds ?? readMaintainedFleetBounds())
        if (probe.isEnabled('hud')) {
          probe.record('hud', 'hud-bounds-add-remove', performance.now() - t0, {
            added: Object.values(changes.added).filter(isFleetChange).length,
            removed: Object.values(changes.removed).filter(isFleetChange).length,
            bounds: result?.bounds ?? null,
          })
        }
        // Auto-reflow disabled — it was making things worse, not better.
        // TODO: reimplement add+delete-as-identity later. For now shapes
        // stay where they are on add/remove; user drags manually.
        return
      }

      // Position/size updates
      const hasUpdate = Object.values(changes.updated)
        .some(([from, to]) => isFleetChange(from) || isFleetChange(to))

      if (!hasUpdate) return

      // Only defer if the user is actively dragging (pointer is down inside
      // tldraw). For programmatic/remote updates, recalc immediately so the
      // HUD reflects the new bounds at the moment they change.
      const isUserDragging = !!mainEditor.inputs?.isPointing
      if (isUserDragging) {
        const updatedFleet = Object.values(changes.updated)
          .filter(([from, to]: any) => isFleetChange(from) || isFleetChange(to))
          .map(([from, to]: any) => ({
            id: to.id,
            type: to.type,
            from: { x: from.x, y: from.y },
            to: { x: to.x, y: to.y },
            changedProps: Object.keys(to.props || {}).filter(k => (from.props || {})[k] !== to.props[k]),
          }))
        panelMovedByUser ||= updatedFleet.some(shape =>
          shape.from.x !== shape.to.x || shape.from.y !== shape.to.y ||
          shape.changedProps.some(key => key === 'w' || key === 'h'))
        log.debug('fleet-gesture', 'fleet update deferred during user drag', { updatedFleet })
        if (probe.isEnabled('hud')) {
          probe.record('hud', 'hud-bounds-defer-drag', 0, { updatedCount: updatedFleet.length })
        }
        draggingRef.current = true
      } else {
        const t0 = probe.isEnabled('hud') ? performance.now() : 0
        const result = fleetBoundsTrackerRef.current?.applyChanges(changes)
        if (result) logFleetBoundsResult(result)
        const updatedFleet = Object.values(changes.updated)
          .filter(([from, to]: any) => isFleetChange(from) || isFleetChange(to))
          .map(([from, to]: any) => {
            const changedProps = Object.keys(to.props || {}).filter(k => (from.props || {})[k] !== to.props[k])
            return { id: to.id, type: to.type, moved: from.x !== to.x || from.y !== to.y, changedProps }
          })
        log.debug('fleet-gesture', 'fleet bounds recompute after shape update', {
          isUserDragging,
          updatedFleet,
          previousBounds: fleetBounds,
          nextBounds: result?.bounds ?? readMaintainedFleetBounds(),
        })
        log.debug('fleet-hud', 'bounds recompute (fleet shape update)', { updatedFleet })
        draggingRef.current = false
        setFleetBounds(result?.bounds ?? readMaintainedFleetBounds())
        if (probe.isEnabled('hud')) {
          probe.record('hud', 'hud-bounds-update', performance.now() - t0, {
            updatedCount: updatedFleet.length,
            bounds: result?.bounds ?? null,
          })
        }
      }
    }, { source: 'all', scope: 'document' })

    const handlePointerUp = () => {
      if (draggingRef.current) {
        const t0 = probe.isEnabled('hud') ? performance.now() : 0
        draggingRef.current = false
        // A panel move is an explicit position choice too. Without retaining
        // its camera frame, reload re-anchors the moved panel's far edge to the
        // document margin and undoes the user's recovery of an offscreen editor.
        const baseAnchor = hudAnchorRef.current
        const effectiveAnchor = readHudCameraAnchor()
        if (panelMovedByUser && baseAnchor && effectiveAnchor) {
          const flowAxis = fleetHudLayoutAxis(mainEditor)
          const anchor = fleetHudAnchorForPersistence({ flowAxis, baseAnchor, effectiveAnchor })
          saveAnchorOffsets(mainEditor, anchor.panOffset, anchor.cameraY, flowAxis)
          hudAnchorPositionedRef.current = true
        }
        panelMovedByUser = false
        const bounds = resetFleetBoundsTracker()
        setFleetBounds(bounds)
        if (probe.isEnabled('hud')) {
          probe.record('hud', 'hud-bounds-pointerup-reset', performance.now() - t0, { bounds })
        }
      }
    }
    window.addEventListener('pointerup', handlePointerUp, true)

    return () => {
      unsub()
      window.removeEventListener('pointerup', handlePointerUp, true)
    }
  }, [mainEditor, readHudCameraAnchor, readMaintainedFleetBounds, resetFleetBoundsTracker])

  // Watch for SVG/HTML page shapes to arrive (async on browser restore).
  // If no saved panOffset exists, reset so it recomputes with real shape bounds.
  // If a saved panOffset exists (from a previous session), keep it — that's the user's position.
  useEffect(() => {
    if (docShapesReady) return
    const unsub = mainEditor.store.listen(({ changes }) => {
      const hasPage = Object.values(changes.added).some((r: any) =>
        r.typeName === 'shape' && isDocumentPageShape(r))
      if (hasPage) {
        setDocShapesReady(true)
        // Only force recompute if we don't have a saved position
        const { saved } = readAnchorShapeForTelemetry(mainEditor, 'doc-shape-arrival')
        if (!saved) {
          hudAnchorRef.current = null
          hudBaseCameraRef.current = mainEditor.getCamera()
        }
      }
    }, { source: 'all', scope: 'document' })
    return unsub
  }, [mainEditor, docShapesReady])

  // In the copy-store HUD, opening the HUD hides fleet shapes in the main
  // editor because CanvasClipPanel renders separate copies. The fork viewport
  // HUD renders the same editor/store, so that global visibility switch would
  // also hide the fleet shapes from the WM viewport itself.
  //
  // Body class + visibility ref (no shape updates here — that causes loops
  // since updating shapes triggers fleetBounds recalc which re-runs this effect)
  useEffect(() => {
    const isOpen = !!(expanded && fleetBounds)
    if (isOpen) {
      document.body.classList.add('fleet-hud-open')
    } else {
      document.body.classList.remove('fleet-hud-open')
    }
    return () => {
      document.body.classList.remove('fleet-hud-open')
    }
  }, [expanded, fleetBounds])

  // A saved HUD anchor is only a camera offset. After a fresh layout selection
  // the fleet shapes can move to a new page-space lane while a stale camera
  // still points at the old lane, leaving every HUD panel far off-screen. Make
  // the HUD self-heal from the authoritative current fleet bounds instead of
  // depending only on external reset event timing.
  useEffect(() => {
    if (!expanded || !fleetBounds || !docShapesReady) return
    const hudCameraAnchor = readHudCameraAnchor()
    if (!hudCameraAnchor) return
    const latestBounds = readMaintainedFleetBounds() || fleetBounds
    const hasFreshBounds =
      latestBounds.x !== fleetBounds.x ||
      latestBounds.y !== fleetBounds.y ||
      latestBounds.w !== fleetBounds.w ||
      latestBounds.h !== fleetBounds.h
    if (hasFreshBounds) setFleetBounds(latestBounds)
    // Reachability is measured on the axis the HUD is PINNED to, which is the
    // flow axis. Across the flow the HUD rides the document, so being off screen
    // there just means the document is scrolled away — that is the layout being
    // right, not lost, and re-deriving would throw away a position the user set.
    const pinnedLost = !hudStillReachable(latestBounds, hudCameraAnchor, fleetHudLayoutAxis(mainEditor))
    let lost = pinnedLost
    // A POSITIONED anchor that leaves every panel outside the viewport while
    // a fresh default would show one is the stuck state, not a scrolled
    // document: the pinned check above cannot see it on a deck, where the
    // loss is on the ride axis. Unpositioned defaults keep the pinned-only
    // verdict — their off-screen-while-presenting state is correct.
    if (!pinnedLost && hudAnchorPositionedRef.current) {
      const healViewport = { w: window.innerWidth, h: window.innerHeight }
      const healPanels = ownedPanelBounds(mainEditor)
      if (healPanels.length > 0 && !hudAnyPanelOnScreen(hudCameraAnchor, healPanels, healViewport)) {
        const healDefault = defaultAnchorForBounds(latestBounds)
        if (healDefault && hudAnyPanelOnScreen(healDefault, healPanels, healViewport)) {
          log.metric(HUD_ANCHOR_METRIC_NS, 'heal: positioned anchor off screen while default on', {
            site: 'bounds-effect',
            panOffset: hudCameraAnchor.panOffset,
            cameraY: hudCameraAnchor.cameraY,
            bounds: latestBounds,
            viewport: healViewport,
          })
          lost = true
        }
      }
    }
    if (!lost) return
    if (userPannedRef.current) return
    ignoreSavedAnchorRef.current = true
    recenterHudForBounds(latestBounds)
  }, [expanded, fleetBounds?.x, fleetBounds?.y, fleetBounds?.w, fleetBounds?.h, docShapesReady, mainEditor, readHudCameraAnchor, readMaintainedFleetBounds, recenterHudForBounds, defaultAnchorForBounds])

  // Touch fleet shapes to invalidate getShapeVisibility cache — only when
  // expanded state actually changes, not on every fleetBounds update.
  const prevExpandedRef = useRef(false)
  useEffect(() => {
    const isOpen = !!(expanded && fleetBounds)
    if (isOpen === prevExpandedRef.current) return
    prevExpandedRef.current = isOpen
    const fleetShapes = mainEditor.getCurrentPageShapes().filter(isMyFleetShape)
    if (fleetShapes.length > 0) {
      const tick = Date.now()
      // Cache-invalidation meta touch on HUD open/close — not a document edit,
      // keep it off the undo stack.
      mainEditor.run(() => {
        mainEditor.updateShapes(fleetShapes.map(s => ({
          id: s.id, type: s.type, meta: { ...s.meta, _visTick: tick },
        })))
      }, { history: 'ignore' })
    }
  }, [expanded, fleetBounds, mainEditor])

  // Track main camera through the WM parent layer. Same-zoom main camera pans
  // enter the core as page-unit deltas; the main-camera layer converts them to
  // screen-pixel motion and the overlay layer inherits only the axis the layout
  // travels on — X on a paper, Y on a talk.
  useEffect(() => {
    if (!expanded) return
    // Two different questions live here and I had conflated them, which broke
    // three-finger pan on a talk.
    //
    // WHEN TO RECOMPUTE is "the camera moved", on either axis. The overlay layer
    // decides which axis it actually rides — that is its policy's whole job — but
    // it has to be reconfigured, and the clip-panel viewport re-synced, whenever
    // the camera changes at all. useFleetGestures drives three-finger pan through
    // the main camera and relies on this poll to mirror it: "3-finger: pan the
    // main canvas from anywhere (even over the panels)... the HUD's camera-poll
    // mirrors a main-camera pan onto the HUD." Gating the poll on the ride axis
    // made it deaf to horizontal pans on a deck, which is the gesture he uses to
    // move through a talk.
    //
    // WHAT COUNTS AS A DELIBERATE REPOSITION is the narrower one, and that IS the
    // ride axis: moving along the flow is navigation, not "I put my HUD here", and
    // persisting an anchor for it would save a position nobody chose.
    const cameraMoved = (
      cam: { x: number; y: number },
      last: { x: number; y: number },
    ) => cam.x !== last.x || cam.y !== last.y
    // The ride axis is read live per update, not captured: flow follows the
    // viewed document, so a chapter<->deck pan swaps which axis counts as a
    // deliberate reposition mid-gesture. Capturing it here would classify (and
    // persist) pans against the axis just left.
    // On a horizontal deck (flowAxis === 'x'), across-flow (y) main-camera pans
    // are peeking into the top margin or scrolling a tall slide (and WMCore's
    // 'pan' policy already moves both the slide and the HUD together without
    // changing the HUD's gap to the slide). Only dragging/resizing a HUD panel
    // (handlePointerUp) repositions the HUD relative to a horizontal deck,
    // whereas on vertical paper (flowAxis === 'y'), panning x adjusts the
    // side-margin position.
    const isDeliberateReposition = (
      cam: { x: number; y: number },
      last: { x: number; y: number },
      flowAxis: Axis,
    ) => flowAxis === 'y' && cam[crossAxis(flowAxis)] !== last[crossAxis(flowAxis)]
    const initialCamera = mainEditor.getCamera()
    let lastCam: { x: number; y: number; z: number } = {
      x: initialCamera.x,
      y: initialCamera.y,
      z: initialCamera.z,
    }
    const readinessWindow = window
    let cameraRestored = isDocumentCameraRestored()
    const onCameraRestored = () => { cameraRestored = true }
    window.addEventListener('camera-restored', onCameraRestored)
    let frame: number | null = null
    let pendingCam: { x: number; y: number; z: number } | null = null
    let lastViewportCamera: { x: number; y: number; z: number } | null = null

    const syncViewportIfChanged = (camera: { x: number; y: number; z: number }) => {
      return syncCanvasClipViewportCameraIfNeeded(
        lastViewportCamera,
        camera,
        readViewportCamera,
        nextCamera => {
          lastViewportCamera = { x: nextCamera.x, y: nextCamera.y, z: nextCamera.z }
          return syncCanvasClipPanelViewportCamera(viewportId, nextCamera)
        },
      )
    }

    const readViewportCamera = (): CameraLike | null => {
      try {
        return mainEditor.getViewport(viewportId as TLViewportId).camera
      } catch {
        return null
      }
    }

    const updateFromCamera = (cam: { x: number; y: number; z: number }) => {
      if (!cameraMoved(cam, lastCam) && cam.z === lastCam.z) return

      const suppressCameraTrackingUntil = Number(readinessWindow.__tldaFleetHudSuppressCameraTrackingUntil || 0)
      const suppressCameraTracking = suppressCameraTrackingUntil > Date.now()
      if (!cameraRestored) {
        // Wait for camera restore, then treat later same-zoom camera changes as deliberate pan.
      } else if (hudAnchorRef.current !== null) {
        const t0 = probe.isEnabled('hud') ? performance.now() : 0
        const flowAxis = fleetHudLayoutAxis(mainEditor)
        if (cam.z !== lastCam.z) {
          const currentAnchor = readHudCameraAnchor()
          if (currentAnchor) {
            const docBounds = getDocumentPageBounds(mainEditor)
            const marginAxis = crossAxis(flowAxis)
            const docNear = docBounds ? (marginAxis === 'x' ? docBounds.minLeft : docBounds.minTop) : null
            hudAnchorRef.current = rebaseFleetHudAnchorOnZoom({
              flowAxis,
              currentAnchor,
              cam,
              lastCam,
              docNear: docNear !== null && Number.isFinite(docNear) ? docNear : null,
            })
            hudBaseCameraRef.current = cam
          }
        }
        // Pre-grab deck tracking: the held anchor is a derived default, not
        // his position, so re-derive its across-flow component from the live
        // strip-top projection on every camera update. Base is rebased with
        // it so the ride delta below doesn't double-apply. His first
        // deliberate strip pan saves and positions, which stops the tracking.
        const writingDefault = !hudAnchorPositionedRef.current && isDeckWritingShape(spatialDeckStripInView(mainEditor)?.shape)
        if ((shouldTrackDeckTops(hudAnchorPositionedRef.current, flowAxis) || writingDefault) && fleetBounds && hudAnchorRef.current) {
          const fresh = defaultAnchorForBounds(fleetBounds)
          if (fresh) {
            // A writing deck has the same zoom/refit behavior, with its margin
            // on x. Track that live edge until the user positions the HUD.
            const anchorKey = flowAxis === 'x' ? 'cameraY' : 'panOffset'
            const marginAxis = crossAxis(flowAxis)
            hudAnchorRef.current = { ...hudAnchorRef.current, [anchorKey]: fresh[anchorKey] }
            hudBaseCameraRef.current = { ...hudBaseCameraRef.current, [marginAxis]: cam[marginAxis] }
          }
        }
        logHudAnchorStateChange('camera-update', flowAxis)
        configureFleetHudOverlayLayer(hudWm, {
          flowAxis,
          panOffset: hudAnchorRef.current.panOffset,
          cameraY: hudAnchorRef.current.cameraY,
          mainCamera: cam,
          baseCamera: hudBaseCameraRef.current,
        })
        const overlayCamera = readFleetHudOverlayLayer(hudWm).camera
        const viewportSyncRegistered = syncViewportIfChanged(overlayCamera)
        const viewportCamera = readViewportCamera()
        const divergence = viewportCamera ? cameraDiff(overlayCamera, viewportCamera) : null
        const cameraDiverged = !viewportSyncRegistered || !viewportCamera || !!(
          divergence &&
          (divergence.maxPan > HUD_CAMERA_DIVERGENCE_PX || divergence.dz > HUD_CAMERA_DIVERGENCE_Z)
        )
        if (cameraDiverged !== hudCameraDivergedRef.current) {
          hudCameraDivergedRef.current = cameraDiverged
          log.metric(HUD_ANCHOR_METRIC_NS, cameraDiverged ? 'camera divergence' : 'camera divergence cleared', {
            mainCamera: cam,
            lastCamera: lastCam,
            baseCamera: hudBaseCameraRef.current,
            expectedViewportCamera: overlayCamera,
            actualViewportCamera: viewportCamera,
            divergence,
            viewportSyncRegistered,
            hudCameraAnchor: readHudCameraAnchor(),
            cameraRestored,
            suppressCameraTracking,
            flowAxis,
            rideAxis: crossAxis(flowAxis),
            deliberateReposition: cam.z === lastCam.z && isDeliberateReposition(cam, lastCam, flowAxis),
            userPanned: userPannedRef.current,
          })
        }
        const hudCameraAnchor = readHudCameraAnchor()
        if (hudCameraAnchor && cam.z === lastCam.z && !suppressCameraTracking && !cameraIsAppMade(mainEditor, cam) && isDeliberateReposition(cam, lastCam, flowAxis)) {
          userPannedRef.current = true
          ignoreSavedAnchorRef.current = false
          const persistedAnchor = fleetHudAnchorForPersistence({
            flowAxis,
            baseAnchor: hudAnchorRef.current,
            effectiveAnchor: hudCameraAnchor,
          })
          saveAnchorOffsets(mainEditor, persistedAnchor.panOffset, persistedAnchor.cameraY, flowAxis)
          hudAnchorPositionedRef.current = true
        }
        if (probe.isEnabled('hud')) {
          probe.record('hud', 'hud-pan-camera-change', performance.now() - t0, { dx: cam.x - lastCam.x })
        }
      }
      lastCam = { x: cam.x, y: cam.y, z: cam.z }
    }

    const flushCamera = () => {
      frame = null
      const cam = pendingCam
      pendingCam = null
      if (cam) updateFromCamera(cam)
    }

    const stop = react('fleet-hud-main-camera', () => {
      const cam = mainEditor.getCamera()
      if (!cameraMoved(cam, lastCam) && cam.z === lastCam.z) return
      pendingCam = { x: cam.x, y: cam.y, z: cam.z }
      if (frame === null) frame = requestAnimationFrame(flushCamera)
    })

    return () => {
      stop()
      if (frame !== null) cancelAnimationFrame(frame)
      window.removeEventListener('camera-restored', onCameraRestored)
    }
  }, [activeTopPad, defaultAnchorForBounds, docShapesReady, fleetBounds, mainEditor, expanded, hudWm, logHudAnchorStateChange, readHudCameraAnchor, readMaintainedFleetBounds, viewportId])

  // Adopt the saved anchor when it arrives in the store — even if the WM anchor
  // is already set to a provisional recomputed default. In large multi-machine
  // rooms the anchor record can sync AFTER the fleet shapes, so the first render
  // recomputes a flush-left default; when the real anchor lands we replace it.
  // Guarded by userPannedRef so a late anchor can't undo a deliberate user pan.
  useEffect(() => {
    const unsub = mainEditor.store.listen(({ changes }) => {
      if (userPannedRef.current) return
      if (ignoreSavedAnchorRef.current) return
      const myAnchorId = getMyAnchorId()
      const isMyAnchor = (r: any) => r?.typeName === 'shape' && r.id === myAnchorId
      const arrivals = [
        ...Object.values(changes.added),
        ...Object.values(changes.updated).map((pair: any) => pair[1]),
      ]
      for (const r of arrivals as any[]) {
        if (isMyAnchor(r)) {
          if (!cameraReady) break
          const saved = anchorMeta(r.meta, fleetHudLayoutAxis(mainEditor))
          if (!saved) break
          // A late-arriving stored anchor that leaves every panel outside
          // the viewport while a fresh default would show one is the stuck
          // state: keep the provisional default rather than adopting it.
          // When both are off (the document leaves no room) the stored
          // tuning replaces the provisional. Without panel bounds there is
          // no verdict, so it applies and the heals re-check once bounds load.
          const arrivalBounds = getFleetBounds(mainEditor)
          const arrivalPanels = ownedPanelBounds(mainEditor)
          const arrivalViewport = { w: window.innerWidth, h: window.innerHeight }
          if (arrivalBounds && arrivalPanels.length > 0 && !hudAnyPanelOnScreen(saved, arrivalPanels, arrivalViewport)) {
            const arrivalDefault = defaultAnchorForBounds(arrivalBounds)
            if (arrivalDefault && hudAnyPanelOnScreen(arrivalDefault, arrivalPanels, arrivalViewport)) {
              log.metric(HUD_ANCHOR_METRIC_NS, 'restore rejected: stored anchor leaves bounds off screen', {
                site: 'adopt-on-arrival',
                panOffset: saved.panOffset,
                cameraY: saved.cameraY,
                bounds: arrivalBounds,
                viewport: arrivalViewport,
              })
              break
            }
          }
          const hudCameraAnchor = readHudCameraAnchor()
          if (hudCameraAnchor?.panOffset !== saved.panOffset || hudCameraAnchor?.cameraY !== saved.cameraY) {
            applyHudAnchor(saved)
            hudAnchorPositionedRef.current = true
          }
          break
        }
      }
    }, { source: 'all', scope: 'document' })
    return unsub
  }, [applyHudAnchor, cameraReady, mainEditor, readHudCameraAnchor, recenterHudForBounds, defaultAnchorForBounds])

  // Block HTML5 file/chip drops on fleet shapes (except chat input areas).
  // With the full-viewport overlay, we check if the drop target is inside
  // an actual fleet shape, not the HUD bounding rect.
  // Drops onto chat input areas are allowed (file attachments).
  // Drops on empty canvas (not on a fleet shape) pass through to tldraw.
  useEffect(() => {
    if (!expanded) return
    const isInsideFleetShape = (clientX: number, clientY: number) => {
      const target = document.elementFromPoint(clientX, clientY)
      if (!target) return false
      return !!target.closest(FLEET_INTERACTION_SHAPE_SELECTOR)
    }
    const isInsideChatInput = (e: DragEvent): boolean => {
      const target = document.elementFromPoint(e.clientX, e.clientY)
      if (!target) return false
      if (target.tagName === 'TEXTAREA' || (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'hidden')) return true
      return !!target.closest('.fleet-chat-input-area')
    }
    const onDragOver = (e: DragEvent) => {
      if (!isInsideFleetShape(e.clientX, e.clientY)) return
      if (isInsideChatInput(e)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
    }
    const onDrop = (e: DragEvent) => {
      if (!isInsideFleetShape(e.clientX, e.clientY)) return
      if (isInsideChatInput(e)) return
      e.preventDefault()
      e.stopPropagation()
    }
    document.addEventListener('dragover', onDragOver, true)
    document.addEventListener('drop', onDrop, true)
    return () => {
      document.removeEventListener('dragover', onDragOver, true)
      document.removeEventListener('drop', onDrop, true)
    }
  }, [expanded])

  // Raise-on-interaction: pointer-down on a fleet shape in the HUD brings it to
  // the front so an overlapping fleet shape's controls/body are grabbable.
  // Scoped to the HUD wrap (never the main canvas) and to fleet shape types only
  // — non-fleet shapes and TLDraw's default stacking are untouched. Capture phase
  // so it fires before inner elements stopPropagation. Guarded to skip when the
  // shape is already frontmost, so it doesn't spam undo/Yjs writes on every tap.
  useEffect(() => {
    if (!expanded) return
    const el = hudRef.current
    if (!el) return
    const onPointerDownCapture = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      const shapeEl = target?.closest?.('.tl-shape[data-shape-id]') as HTMLElement | null
      if (!shapeEl) return
      const type = shapeEl.getAttribute('data-shape-type') || ''
      if (!FLEET_SHAPE_TYPES.has(type)) return
      const shapeId = shapeEl.getAttribute('data-shape-id')
      if (!shapeId) return
      // Only ever raise MY OWN fleet shapes. Scoping by type alone would let a
      // foreign (identity, device)'s panel — present in the shared store but not
      // in my HUD — be the frontmost and get raised into my interaction, which
      // is the click/filter hijack this fix exists to kill.
      const fleetSorted = mainEditor.getCurrentPageShapesSorted().filter(isMyFleetShape)
      const frontmost = fleetSorted[fleetSorted.length - 1]
      if (frontmost && frontmost.id === shapeId) return
      // Raising on tap is a focus/compositing affordance, not a document edit —
      // keep it off the undo stack (still source:'user', so it syncs/persists).
      mainEditor.run(() => mainEditor.bringToFront([shapeId as any]), { history: 'ignore' })
    }
    el.addEventListener('pointerdown', onPointerDownCapture, true)
    return () => el.removeEventListener('pointerdown', onPointerDownCapture, true)
  }, [expanded, mainEditor])

  // Route undo/redo to the MAIN editor when working inside the HUD. The HUD runs
  // a second (copy-store) editor with its OWN history that is ephemeral and
  // unmarked — so a Cmd+Z aimed at it lumps several operations into one step.
  // The main editor's history is the marked, persistent one (create/delete/move
  // each their own step), so intercept the key here and drive main.undo/redo
  // instead of the copy editor's throwaway stack.
  useEffect(() => {
    if (!expanded) return
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const k = e.key.toLowerCase()
      if (k !== 'z' && k !== 'y') return
      const wrap = hudRef.current
      if (!wrap) return
      const t = e.target as Node | null
      const inHud = (t && wrap.contains(t)) || (document.activeElement instanceof Node && wrap.contains(document.activeElement))
      if (!inHud) return // main-canvas undo keeps its normal path
      const targetEl = t instanceof Element ? t : document.activeElement instanceof Element ? document.activeElement : null
      if (targetEl?.closest('.fleet-source-editor')) return
      e.preventDefault()
      e.stopImmediatePropagation()
      const redo = k === 'y' || (k === 'z' && e.shiftKey)
      if (redo) mainEditor.redo()
      else mainEditor.undo()
    }
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => window.removeEventListener('keydown', onKeyDownCapture, true)
  }, [expanded, mainEditor])

  // Toggle .hud-layout-active on the wrap div when fleet shapes are selected
  // in the HUD editor. This enables pointer-events on .tl-canvas so drag-box
  // select works — but ONLY when the user has already clicked ⊞ to enter layout
  // mode. Normal browsing (nothing selected) keeps the canvas pointer-events: none
  // so empty-area clicks pass through to the main canvas as always.
  useEffect(() => {
    if (!expanded) return
    const el = hudRef.current
    if (!el) return

    // HACK: Safety valve — if pointer-events:none was restored mid-drag
    // (e.g. class removed by a React re-render), TLDraw never sees pointerup
    // and stays stuck in brushing/pointing_canvas with isPointing=true.
    // On any window pointerup, if the overlay editor is still "pointing" AND
    // the canvas is blocked (pointer-events:none), force-dispatch pointer_up.
    // Guard: if the canvas is pointer-events:auto (hud-layout-active), TLDraw
    // will receive the native pointerup itself — dispatching here causes a
    // double pointer_up that fires selectOnCanvasPointerUp in idle state,
    // clearing the brush selection immediately after it completes.
    const onWindowPointerUp = (e: PointerEvent) => {
      const editor = overlayEditorRef.current
      if (!editor) return
      if (!editor.inputs.isPointing) return
      const canvas = el.querySelector('.tl-canvas')
      if (canvas && getComputedStyle(canvas).pointerEvents !== 'none') return
      editor.dispatch({
        type: 'pointer', name: 'pointer_up', target: 'canvas',
        pointerId: e.pointerId, point: { x: e.clientX, y: e.clientY, z: 0.5 },
        shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey,
        metaKey: e.metaKey, button: e.button, buttons: e.buttons,
      } as any)
    }
    window.addEventListener('pointerup', onWindowPointerUp, true)

    return () => {
      window.removeEventListener('pointerup', onWindowPointerUp, true)
      exitFleetLayoutMode()
      document.body.classList.remove('fleet-hud-fleet-selected')
    }
  }, [expanded, reconcileLayoutActive])

  useEffect(() => {
    if (!expanded) return
    let cleanup: (() => void) | null = null
    let raf = 0
    const install = () => {
      const el = hudRef.current
      if (!el) {
        raf = requestAnimationFrame(install)
        return
      }
      cleanup = installFleetHudResizeCursor(el)
    }
    install()
    return () => {
      cancelAnimationFrame(raf)
      cleanup?.()
    }
  }, [expanded])

  // Reset camera refs when fleet layout code recreates shapes and emits
  // `fleet-hud-reset`, so the overlay re-centers on the new shape bounds.
  useEffect(() => {
    const onReset = (e: Event) => {
      // preserveAnchor (plain reload): a missing anchor may just be unsynced or
      // identity-unresolved. Reset the refs so the HUD recomputes a provisional
      // default, but do NOT delete the saved anchor — deleting it here is what
      // destroyed the user's position when the anchor synced late (drift Path A).
      // The adopt-on-arrival listener restores the real position once it lands.
      // Destructive callers (layout switch, emergency recovery) omit the flag.
      const preserveAnchor = !!(e as CustomEvent)?.detail?.preserveAnchor
      hudAnchorRef.current = null
      hudBaseCameraRef.current = mainEditor.getCamera()
      if (!preserveAnchor) ignoreSavedAnchorRef.current = true
      if (!preserveAnchor) {
        try {
          const myAnchorId = getMyAnchorId()
          const anchor = mainEditor.getShape(myAnchorId as any)
          if (anchor) {
            // Anchor lifecycle is UI bookkeeping — keep off the undo stack.
            mainEditor.run(() => {
              if (anchor.isLocked) mainEditor.updateShape({ id: myAnchorId as any, type: 'geo', isLocked: false })
              mainEditor.deleteShape(myAnchorId as any)
            }, { history: 'ignore' })
          }
        } catch {
          // Reset cannot continue if the old anchor could not be removed, and
          // this overlay has no owned non-modal error surface.
          return
        }
      }
      const nextBounds = resetFleetBoundsTracker()
      recenterHudForBounds(nextBounds)
      hudAnchorPositionedRef.current = false
      setFleetBounds(nextBounds)
    }
    // Toggle: FleetIconPill click dispatches fleet-hud-toggle
    const onToggle = (e: Event) => {
      setExpanded(prev => {
        const requested = (e as CustomEvent)?.detail?.expanded
        const next = resolveFleetHudToggle(prev, requested)
        writeFleetHudExpanded(next)
        return next
      })
    }
    // Wrap: the layout was translated onto a new document and the camera was
    // translated by the same document offset. Both are already done when this
    // fires; the HUD's own anchor is the third move. The panels moved dx page
    // units, which the HUD draws 1:1, while the camera move slides them dx*z
    // the other way — the anchor absorbs the difference so the panels hold
    // their screen position over the new document.
    //
    // This reads the anchor before the camera-tracking reaction runs: that one
    // is rAF-deferred and the navigation path dispatches synchronously, so the
    // value read here is the pre-move anchor and applyHudAnchor rebases the
    // overlay onto the camera the navigation just set.
    const onWrap = (e: Event) => {
      const detail = (e as CustomEvent<FleetHudWrapDetail>)?.detail
      if (!detail) return
      // Before the HUD has ever been expanded the anchor exists only as the
      // saved shape. It has to be shifted too, or opening the HUD after a
      // navigation reads an anchor that belongs to the document you left.
      const { saved: savedAnchor } = readAnchorShapeForTelemetry(mainEditor, 'wrap')
      const base = readHudCameraAnchor()
        ?? savedAnchor
      if (!base) return
      const next = translateFleetHudAnchorForDocumentWrap({
        flowAxis: fleetHudLayoutAxis(mainEditor),
        baseAnchor: base,
        dx: detail.dx,
        dy: detail.dy,
        screenDx: detail.screenDx,
      })
      applyHudAnchor(next)
      saveAnchorOffsets(mainEditor, next.panOffset, next.cameraY, fleetHudLayoutAxis(mainEditor))
      setFleetBounds(resetFleetBoundsTracker())
    }
    window.addEventListener(FLEET_HUD_RESET_EVENT, onReset)
    window.addEventListener(FLEET_HUD_TOGGLE_EVENT, onToggle)
    window.addEventListener(FLEET_HUD_WRAP_EVENT, onWrap)
    return () => {
      window.removeEventListener(FLEET_HUD_RESET_EVENT, onReset)
      window.removeEventListener(FLEET_HUD_TOGGLE_EVENT, onToggle)
      window.removeEventListener(FLEET_HUD_WRAP_EVENT, onWrap)
    }
  }, [applyHudAnchor, mainEditor, readHudCameraAnchor, recenterHudForBounds, resetFleetBoundsTracker])

  const hudShapePredicate = useMemo(() => {
    const owner = {
      userId: identityId,
      deviceId: deviceReady ? getDeviceId() : '',
    }
    return (shape: TLShape) => shouldRenderLockedFleetViewportShape(shape, owner)
  }, [deviceReady, identityId])

  // Fail loud instead of silently rendering an empty HUD. A common phi/iPad
  // failure mode is a new browser device id: same-user fleet shapes exist in
  // the room, but none are owned by this (identity, device), so the main canvas
  // hides them and the HUD has no bounds to render.
  if (!fleetBounds) {
    if (guideActive && identityId && guideDeviceId) {
      return (
        <FleetHudEmptyDiagnostic
          diagnostic={getFleetHudDiagnostic(mainEditor)}
          onDismiss={dismissGuide}
        />
      )
    }
    return null
  }

  // Once panels exist, the setup guide must not cover their controls.
  // FleetIconPill in the build-pills-row handles show/hide.
  if (!expanded) {
    return null
  }

  const activeFleetBounds = readMaintainedFleetBounds() || fleetBounds

  // Camera anchor: computed once on first expand from the document's current
  // screen position, then held by the WM overlay layer. X tracks pan only (no
  // zoom). Y is fixed after initial layout.
  if (hudAnchorRef.current === null) {
    // Position the overlay so the page-space placement set by createFleetLayout
    // shows through 1:1. The whole layout (margins, widths, gaps) lives in those
    // page coords; the HUD offset is purely "where the document's left edge sits
    // on screen" and reads NO layout parameter — layout sizing and HUD position
    // are completely independent.
    // Guard: if SVG/HTML page shapes haven't loaded yet (browser restore path),
    // defer until docShapesReady — avoids the window.innerWidth/2 fallback that
    // placed fleet shapes in the middle of the document text.
    if (!docShapesReady || !cameraReady) return null
    // Compensate this (identity, device)'s horizontal layout offset so the
    // viewer's OWN shapes render in their canonical doc-relative position no
    // matter which horizontal zone they physically occupy. The VERTICAL offset
    // (the disjoint lane that keeps owners from overlapping) needs no
    // compensation here — cameraY derives from this layout's own bounds either
    // way, so the HUD pins my layout regardless of its lane.
    const anchor = defaultAnchorForBounds(activeFleetBounds)
    if (!anchor) return null
    applyHudAnchor(anchor, { syncViewport: false })
    hudAnchorPositionedRef.current = false
    // This is a *derived default*, not a user-chosen position. Do NOT persist it:
    // a saved anchor may simply be unsynced (large multi-machine rooms deliver it
    // in a later chunk), and saving the default here would overwrite the real
    // position. The anchor is persisted only on a real user pan (see pan tracking
    // above); if a saved anchor arrives late, the adopt-on-arrival listener picks
    // it up and replaces this provisional value.
  }

  // Cross-axis move (chapter <-> deck): the held anchor's values were derived
  // under the other axis and its pinned/ride roles just swapped. Adopt the
  // stored anchor when it was written under this axis, else re-derive the
  // default. Either way the pre-flip deliberate position does not survive —
  // userPanned described the other axis, and leaving it set would both skip
  // every later heal and persist the stale values as chosen. Render-body
  // effect, like the two anchor derivations around it.
  if (lastHudFlowAxisRef.current !== null && lastHudFlowAxisRef.current !== renderFlowAxis) {
    const storedMeta = mainEditor.getShape(getMyAnchorId() as TLShapeId)?.meta
    const enteringWriting = isDeckWritingShape(spatialDeckStripInView(mainEditor)?.shape)
    const flipDefault = defaultAnchorForBounds(activeFleetBounds)
    const resolved = resolveAnchorAfterFlowFlip({
      // A saved writing offset belongs to its previous camera framing. On
      // entry from preview, frame the margin against this view's live edge.
      // A reload within the same arrangement still restores its saved anchor.
      storedMeta: enteringWriting ? undefined : storedMeta,
      flowAxis: renderFlowAxis,
      defaultAnchor: flipDefault,
    })
    if (resolved) {
      // An adopted stored anchor that leaves every panel outside the
      // viewport while the fresh default would show one is the stuck state
      // carried across the flip: take the default instead. When both are off
      // (the newly entered document leaves no room) the stored tuning is kept.
      let flipAnchor = resolved.anchor
      let flipAdopted = resolved.adopted
      const flipViewport = { w: window.innerWidth, h: window.innerHeight }
      const flipPanels = ownedPanelBounds(mainEditor)
      if (resolved.adopted && flipDefault && flipPanels.length > 0
        && !hudAnyPanelOnScreen(resolved.anchor, flipPanels, flipViewport)
        && hudAnyPanelOnScreen(flipDefault, flipPanels, flipViewport)) {
        log.metric(HUD_ANCHOR_METRIC_NS, 'restore rejected: stored anchor leaves bounds off screen', {
          site: 'flow-flip',
          panOffset: resolved.anchor.panOffset,
          cameraY: resolved.anchor.cameraY,
          bounds: activeFleetBounds,
          viewport: flipViewport,
        })
        flipAnchor = flipDefault
        flipAdopted = false
      }
      applyHudAnchor(flipAnchor, { syncViewport: false })
      ignoreSavedAnchorRef.current = !flipAdopted
      userPannedRef.current = false
      hudAnchorPositionedRef.current = flipAdopted
    }
  }
  lastHudFlowAxisRef.current = renderFlowAxis
  // A flow flip may just have replaced this anchor. Do not reapply the old
  // orientation's offsets immediately after deriving the new ones.
  const baseAnchor = hudAnchorRef.current
  if (!baseAnchor) return null
  configureFleetHudOverlayLayer(hudWm, {
    flowAxis: renderFlowAxis,
    panOffset: baseAnchor.panOffset,
    cameraY: baseAnchor.cameraY,
    mainCamera: mainEditor.getCamera(),
    baseCamera: hudBaseCameraRef.current,
  })
  const renderHudCameraAnchor = readHudCameraAnchor()
  if (!renderHudCameraAnchor) return null

  if (renderHudCameraAnchor !== null) {
    const renderPinnedLost = !hudStillReachable(activeFleetBounds, renderHudCameraAnchor, renderFlowAxis)
    let renderLost = renderPinnedLost
    // Same positioned-anchor check as the bounds effect above: a stored
    // position that leaves every panel outside the viewport while the fresh
    // default would show one is the stuck restore, and this render-body pass
    // is what catches it on the arrival frame itself.
    if (!renderPinnedLost && hudAnchorPositionedRef.current) {
      const renderViewport = { w: window.innerWidth, h: window.innerHeight }
      const renderPanels = ownedPanelBounds(mainEditor)
      if (renderPanels.length > 0 && !hudAnyPanelOnScreen(renderHudCameraAnchor, renderPanels, renderViewport)) {
        const renderDefault = defaultAnchorForBounds(activeFleetBounds)
        if (renderDefault && hudAnyPanelOnScreen(renderDefault, renderPanels, renderViewport)) {
          log.metric(HUD_ANCHOR_METRIC_NS, 'heal: positioned anchor off screen while default on', {
            site: 'render-body',
            panOffset: renderHudCameraAnchor.panOffset,
            cameraY: renderHudCameraAnchor.cameraY,
            bounds: activeFleetBounds,
            viewport: renderViewport,
          })
          renderLost = true
        }
      }
    }
    if (!userPannedRef.current && renderLost) {
      const anchor = defaultAnchorForBounds(activeFleetBounds)
      if (anchor) {
        applyHudAnchor(anchor, { syncViewport: false })
        ignoreSavedAnchorRef.current = true
        userPannedRef.current = false
        hudAnchorPositionedRef.current = false
      }
    }
  }

  const overlayLayer = readFleetHudOverlayLayer(hudWm, {
    userId: getHumanId(),
    deviceId: deviceReady ? getDeviceId() : '',
  })
  return (
    <>
      <div
        className="fleet-hud-wrap"
        ref={hudRef}
        style={{ position: 'fixed', inset: 0, width: '100vw', height: '100vh' }}
      >
        <CanvasClipPanel
          mainEditor={mainEditor}
          viewportId={viewportId}
          bounds={activeFleetBounds}
          panelWidth={window.innerWidth}
          maxHeightFraction={1}
          lockCamera={true}
          liveEdit={true}
          wmSurface={{ wm: hudWm, layerId: FLEET_HUD_OVERLAY_LAYER_ID, surfaceId: overlayLayer.overlayLayerId }}
          fullViewport={true}
          disableCulling={true}
          shapePredicate={hudShapePredicate}
          customGestureActiveRef={fleetTouchGestureActiveRef}
          onEditorMount={(e) => {
            overlayEditorRef.current = e
            setHudEditor(e)
            if (e) {
              attachLayoutStoreListener(e)
            } else {
              layoutStoreUnsubRef.current?.()
              layoutStoreUnsubRef.current = null
              layoutStoreEditorRef.current = null
            }
          }}
          className="fleet-hud"
        />
        <SuggestionTip />
      </div>
    </>
  )
}
