import type { Editor, TLBaseBoxShape, TLResizeInfo, TLShape, TLShapeId, TLShapePartial, TLViewportId } from 'tldraw'
import { createShapeId, resizeBox } from 'tldraw'
// @ts-ignore — vanilla JS module
import { getHumanId, getHumanName, getDeviceId, whenDeviceReady } from '../fleet/fleet-data.mjs'
// @ts-ignore — vanilla JS module
import { isDocumentPageShape } from './document-pages'
import { setFleetNudgeGuides, clearFleetNudgeGuides } from './fleet-nudge-guides'
import { maximizedFleetPanel } from './fleet-maximize'
import {
  closestFleetNudgeGuide,
  completeFleetNudgeGuides,
  fleetNudgeGuidesForFeatures,
  highlightFleetNudgeGuides,
  mergeFleetNudgeGuides,
  type FleetNudgeGridFeature,
  type FleetNudgeGridGuide,
  type FleetNudgeGridMatch,
} from './fleet-nudge-grid'
import { readPermanentGuides, writePermanentGuides } from './fleet-permanent-guide-store'
import { getFleetNudgeStrengthPx } from '../readabilityProfile'
import { dispatchFleetHudReset, getHudEditor, markMainEditorHistoryStoppingPoint } from '../wm/editor-host-bridge'
import { getEditorWMCore } from '../wm/editor-wm'
import { frameFromHudPresence, type FleetInteractionFrame } from '../wm/fleet-interaction-frame'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { clientPointToPage } from '../wm/viewport-coordinates'
import {
  FLEET_SHAPE_TYPES,
  fleetPanelDefaultProps,
} from './fleet-panel-registry'
import { shouldRepairFleetPanelOwnership, type FleetOwnerProps } from './fleet-owner-repair'
import {
  getAnchorIdForOwnerKey,
  getMyAnchorId,
  isFleetShapeForOwnerKey,
  isMyFleetShape,
} from './fleet-ownership'
import {
  buildFleetLayoutPlanInput,
  getFleetLayoutDocumentBounds,
} from './fleet-layout-context'
import { laneDy, layoutOffset } from './fleet-layout-geometry'
import { planFleetLayoutShapes, type FleetLayoutVariant } from './fleet-layout-plan'
import type { FleetChatFilter } from './fleet-layout-seeding'
import {
  enterFleetLayoutMode,
  syncFleetLayoutSelectionViewport,
  withFleetLayoutSelectionIntent,
} from '../overlays/fleet-layout-mode'

export {
  FLEET_INTERACTION_SHAPE_SELECTOR,
  FLEET_PANEL_DEFINITIONS,
  FLEET_PANEL_REGISTRY,
  FLEET_SHAPE_SELECTOR,
  FLEET_SHAPE_TYPES,
  FLEET_TOOL_DIMS,
  fleetPanelDefaultProps,
  type FleetPanelDefinition,
  type FleetPanelType,
} from './fleet-panel-registry'
export {
  FLEET_HUD_ANCHOR_ID,
  getAnchorIdForOwnerKey,
  getMyAnchorId,
  isFleetShapeForOwnerKey,
  isMyFleetShape,
} from './fleet-ownership'
export {
  buildFleetLayoutPlanInput,
  fleetLayoutPanelCount,
  getDocumentPageBounds,
  type DocumentPageBounds,
} from './fleet-layout-context'
export { laneDy, layoutOffset } from './fleet-layout-geometry'
export { planFleetLayoutShapes, type FleetLayoutPlan, type FleetLayoutShapePlan, type FleetLayoutVariant } from './fleet-layout-plan'
export { defaultFleetLayoutChatFilters, type FleetChatFilter } from './fleet-layout-seeding'

type FleetNudgeRect = {
  id: TLShapeId
  left: number
  right: number
  top: number
  bottom: number
}

/** The page-space line a nudge is pulling toward, for drawing the guide. */
export type FleetNudgeGuide = FleetNudgeGridGuide

/**
 * The feature of the dragged rect a match pulls. Translate moves all four edges; a
 * resize moves only the edges the grabbed handle carries, which is the whole
 * difference between the two paths.
 */
type FleetNudgeFeature = FleetNudgeGridFeature

type FleetNudgeMatch = FleetNudgeGridMatch

const ALL_FLEET_NUDGE_FEATURES: ReadonlySet<FleetNudgeFeature> = new Set<FleetNudgeFeature>([
  'left', 'right', 'top', 'bottom',
])

/**
 * Inside the capture zone the panel goes to the line. Outside it, nothing
 * happens. There is no third state: a match that is taken is drawn, and a match
 * that is drawn is taken, which is why this single test decides both.
 *
 * It used to move a fixed 35% of the way and never accumulate — every frame
 * recomputes the dragged rect from the pointer, so the partial is never fed
 * back. The panel therefore settled 65% short of the guide it had just been
 * shown, however long you held it: "the places the fucking shape jumps to are
 * not aligned with the fucking lines". A pull worth drawing a guide for is worth
 * completing.
 */
function takenMatch(match: FleetNudgeMatch | null, threshold: number): FleetNudgeMatch | null {
  if (match === null || Math.abs(match.delta) > threshold) return null
  return match
}

function fleetNudgeRectForBox(id: TLShapeId, x: number, y: number, w: number, h: number): FleetNudgeRect {
  const left = x
  const top = y
  const right = left + w
  const bottom = top + h
  return {
    id,
    left,
    right,
    top,
    bottom,
  }
}

function fleetNudgeRectForShape(editor: Editor, shape: TLShape): FleetNudgeRect | null {
  const bounds = editor.getShapePageBounds(shape.id)
  if (!bounds) return null
  return fleetNudgeRectForBox(shape.id, bounds.x, bounds.y, bounds.w, bounds.h)
}

function fleetNudgeRectForCurrentShape(shape: TLShape): FleetNudgeRect | null {
  const panel = shape as TLShape & { x: number; y: number; props?: { w?: number; h?: number } }
  const w = panel.props?.w
  const h = panel.props?.h
  if (typeof w !== 'number' || typeof h !== 'number') return null
  return fleetNudgeRectForBox(shape.id, panel.x, panel.y, w, h)
}

/**
 * The panels a drag may align against: mine, not the one being dragged, not
 * something else in the selection — **and in the same layer as the drag.**
 *
 * Skip, 2026-08-12 20:05:12 EDT, on a nudge reaching across to the ribbon and
 * the document margin: *"it's not supposed to fucking cross layers, dude."* And
 * on math notes swept into panel snapping, 2026-08-13 03:49:21 EDT: *"That's
 * not even the right fucking layer, dude."*
 *
 * Ownership was doing the layer's job here. `isMyFleetShape` is a fact about
 * who made a shape, and two panels I own can be in different layers — a panel
 * the HUD is projecting is in the HUD viewport's coordinate layer while the
 * same kind of panel on the bare canvas is in `document-page`. Those layers
 * both take page coordinates, so the numbers compare cleanly and mean nothing:
 * identical page coordinates in two layers are nowhere near each other on the
 * display. A rect built from `getShapePageBounds` cannot show that, which is
 * why the pull looked correct and landed somewhere else.
 */
function collectFleetPanelNudgeCandidates(editor: Editor, current: TLShape): FleetNudgeRect[] {
  const selectedIds = new Set(editor.getSelectedShapeIds())
  const wm = getEditorWMCore(editor)
  return editor.getCurrentPageShapes()
    .filter(shape => shape.id !== current.id && !selectedIds.has(shape.id) && isMyFleetShape(shape))
    .filter(shape => wm.sameLayer(shape, current))
    // Add a group restriction here if fleet-panel nudging becomes group-scoped.
    .map(shape => fleetNudgeRectForShape(editor, shape))
    .filter((rect): rect is FleetNudgeRect => rect !== null)
}

/**
 * `live` names the features that are free to move. A translate hands over all
 * four; a resize hands over only the ones its handle carries, so the pull can
 * never be offered on an edge that is standing still — which is the same
 * taken-is-drawn invariant `takenMatch` keeps, one step earlier.
 */
function closestFleetPanelNudge(
  dragged: FleetNudgeRect,
  candidates: FleetNudgeRect[],
  grid: FleetNudgeGuide[],
  threshold: number,
  live: ReadonlySet<FleetNudgeFeature> = ALL_FLEET_NUDGE_FEATURES,
  permanent: FleetNudgeGuide[] = [],
): { dx: FleetNudgeMatch | null; dy: FleetNudgeMatch | null } {
  // A permanent line is an alignment, not a spacing coincidence: the layout named
  // it, so it belongs in the tier that wins outright rather than the one consulted
  // only when nothing lines up.
  const alignmentX = new Set([
    ...candidates.flatMap(candidate => [candidate.left, candidate.right]),
    ...permanent.filter(guide => guide.axis === 'x').map(guide => guide.line),
  ])
  const alignmentY = new Set([
    ...candidates.flatMap(candidate => [candidate.top, candidate.bottom]),
    ...permanent.filter(guide => guide.axis === 'y').map(guide => guide.line),
  ])
  const alignmentGrid = grid.filter(guide => guide.axis === 'x'
    ? alignmentX.has(guide.line)
    : alignmentY.has(guide.line))
  const closestAlignmentX = closestFleetNudgeGuide(dragged, alignmentGrid, 'x', live)
  const closestAlignmentY = closestFleetNudgeGuide(dragged, alignmentGrid, 'y', live)

  // An edge that lines up wins outright. Equal-gap spacing is only
  // consulted on an axis that has no alignment to offer.
  //
  // These are not comparable by distance. Alignment gives at most four lines per
  // panel; equal-gap gives two per panel per DISTINCT GAP IN THE SCENE, so with
  // a screen of panels it is thousands of lines and one of them is nearly always
  // nearer than the alignment you were reaching for. Taking the closest of the
  // union means the obvious position loses to a spacing coincidence — which is
  // "it doesn't wanna fucking snap there, despite everything being perfectly
  // aligned" and "it wants to snap to a bunch of weird shit" in one behaviour.
  const alignedX = closestAlignmentX && Math.abs(closestAlignmentX.delta) <= threshold ? closestAlignmentX : null
  const alignedY = closestAlignmentY && Math.abs(closestAlignmentY.delta) <= threshold ? closestAlignmentY : null
  if (alignedX && alignedY) return { dx: alignedX, dy: alignedY }

  return {
    dx: alignedX ?? closestFleetNudgeGuide(dragged, grid, 'x', live),
    dy: alignedY ?? closestFleetNudgeGuide(dragged, grid, 'y', live),
  }
}

/** The guide is the taken match and nothing else, on both paths. */
function drawFleetNudgeGuides(
  editor: Editor,
  taken: (FleetNudgeMatch | null)[],
  grid: FleetNudgeGuide[],
  additional: FleetNudgeGuide[] = [],
  isActive?: () => boolean,
) {
  setFleetNudgeGuides(editor, [
    ...highlightFleetNudgeGuides(grid, taken),
    ...additional.map(guide => ({ ...guide, highlighted: true })),
  ], isActive)
}

/**
 * The capture zone in page units: how close the feature has to be before the
 * snap takes. The strength is screen px, so it is the same apparent distance at
 * any zoom. Zero (the preference turned off) has no capture zone at all.
 */
/** The lines the layout in effect made permanent, for this person and device. */
function currentPermanentGuides(): FleetNudgeGuide[] {
  return readPermanentGuides(getHumanId(), getDeviceId())
}

function fleetNudgeThreshold(editor: Editor): number | null {
  const strength = getFleetNudgeStrengthPx()
  if (strength <= 0) return null
  return strength / (editor.getZoomLevel() || 1)
}

export function nudgeFleetPanelTranslate(
  editor: Editor,
  _initial: TLShape,
  current: TLShape,
  options: { isActive?: () => boolean } = {},
): TLShapePartial | void {
  // Every exit clears. A guide left standing outlives the drag that drew it and
  // then points at nothing.
  if (maximizedFleetPanel.get()?.id === current.id) return clearFleetNudgeGuides()
  if (current.parentId !== editor.getCurrentPageId()) return clearFleetNudgeGuides()
  if (!isMyFleetShape(current)) return clearFleetNudgeGuides()

  const candidates = collectFleetPanelNudgeCandidates(editor, current)
  // The permanent lines are the other source of a grid, and on a layout that
  // places one panel they are the only one — so an empty candidate list is not
  // an empty grid any more.
  const permanent = currentPermanentGuides()
  if (candidates.length === 0 && permanent.length === 0) return clearFleetNudgeGuides()

  const dragged = fleetNudgeRectForCurrentShape(current)
  if (!dragged) return clearFleetNudgeGuides()

  const threshold = fleetNudgeThreshold(editor)
  if (threshold === null) return clearFleetNudgeGuides()

  const grid = fleetNudgeGuidesForFeatures(
    mergeFleetNudgeGuides(completeFleetNudgeGuides(dragged, candidates), permanent),
    ALL_FLEET_NUDGE_FEATURES,
  )
  const { dx, dy } = closestFleetPanelNudge(dragged, candidates, grid, threshold, ALL_FLEET_NUDGE_FEATURES, permanent)

  // One decision, read twice. The guide and the move cannot disagree about
  // whether a match was taken, because they are the same value.
  const takenX = takenMatch(dx, threshold)
  const takenY = takenMatch(dy, threshold)

  drawFleetNudgeGuides(editor, [takenX, takenY], grid, [], options.isActive)

  if (!takenX && !takenY) return

  return {
    id: current.id,
    type: current.type,
    x: current.x + (takenX ? takenX.delta : 0),
    y: current.y + (takenY ? takenY.delta : 0),
  } as TLShapePartial
}

/**
 * The features a resize handle actually moves. Grab the right edge and the left
 * one stands still, so only `right` may be offered a pull. An edge handle locks
 * the other axis outright. A flipped drag (negative scale) turns the grabbed
 * edge into the opposite one, so that axis sits the pull out rather than
 * snapping to a line it would land past.
 */
function liveFleetResizeFeatures(handle: string, scaleX: number, scaleY: number): Set<FleetNudgeFeature> {
  const live = new Set<FleetNudgeFeature>()
  if (scaleX > 0) {
    if (handle.includes('left')) live.add('left')
    if (handle.includes('right')) live.add('right')
  }
  if (scaleY > 0) {
    if (handle.includes('top')) live.add('top')
    if (handle.includes('bottom')) live.add('bottom')
  }
  return live
}

/**
 * Turn a match on a moving feature into the axis the resize should land on. The
 * edge you did not grab is the anchor: pulling the grabbed edge by `delta` moves
 * it by `delta`. A pull that would invert the panel is refused, and refusing it
 * here is what stops a guide being
 * drawn for a move that will not happen.
 */
function pullResizedAxis(
  match: FleetNudgeMatch | null,
  start: number,
  size: number,
  startIsMoving: boolean,
): { start: number; size: number } | null {
  if (match === null) return null
  const edgeDelta = match.delta
  const next = startIsMoving
    ? { start: start + edgeDelta, size: size - edgeDelta }
    : { start, size: size + edgeDelta }
  return next.size >= 1 ? next : null
}

/**
 * The resize twin of `nudgeFleetPanelTranslate`, and the reason it is a separate
 * function rather than the same one: a translate moves the whole rect, so a
 * single delta applies to the shape, while a resize moves only the edge you
 * grabbed, so the pull has to change `w`/`h` and not `x`/`y` alone. Everything
 * that decides *whether* to pull — the matcher, the capture zone, the guides —
 * is the one shared with translate.
 *
 * Returns the ordinary `resizeBox` result whenever nothing is pulling, so this
 * is a drop-in for the `BaseBoxShapeUtil.onResize` it replaces.
 */
export function nudgeFleetPanelResize<T extends TLBaseBoxShape>(
  editor: Editor,
  shape: T,
  info: TLResizeInfo<T>,
  options: { additionalGuides?: FleetNudgeGuide[]; isActive?: () => boolean } = {},
): T {
  // `resizeBox` builds a fresh record with fresh props every call, so the pull
  // is written onto it rather than spread into another copy.
  const box = resizeBox(shape, info)
  if (maximizedFleetPanel.get()?.id === shape.id) {
    clearFleetNudgeGuides()
    return box
  }
  const resized = () => {
    if (options.additionalGuides?.length) {
      setFleetNudgeGuides(editor, options.additionalGuides, options.isActive)
    } else {
      clearFleetNudgeGuides()
    }
    return box
  }

  if (shape.parentId !== editor.getCurrentPageId()) return resized()
  if (!isMyFleetShape(shape)) return resized()
  // 'scale_shape' is a whole selection being scaled at once; the panels inside it
  // are moving relative to each other's neighbours, not lining up with them.
  if (info.mode !== 'resize_bounds') return resized()

  const live = liveFleetResizeFeatures(info.handle, info.scaleX, info.scaleY)
  if (live.size === 0) return resized()

  const candidates = collectFleetPanelNudgeCandidates(editor, shape)
  const permanent = currentPermanentGuides()
  if (candidates.length === 0 && permanent.length === 0) return resized()

  const threshold = fleetNudgeThreshold(editor)
  if (threshold === null) return resized()

  const dragged = fleetNudgeRectForBox(shape.id, box.x, box.y, box.props.w, box.props.h)
  const grid = fleetNudgeGuidesForFeatures(
    mergeFleetNudgeGuides(completeFleetNudgeGuides(dragged, candidates), permanent),
    live,
  )
  const { dx, dy } = closestFleetPanelNudge(dragged, candidates, grid, threshold, live, permanent)

  const takenX = takenMatch(dx, threshold)
  const takenY = takenMatch(dy, threshold)
  const pullX = pullResizedAxis(takenX, dragged.left, box.props.w, info.handle.includes('left'))
  const pullY = pullResizedAxis(takenY, dragged.top, box.props.h, info.handle.includes('top'))

  // Drawn only where the pull survived, so a refused pull leaves no line behind.
  drawFleetNudgeGuides(
    editor,
    [pullX ? takenX : null, pullY ? takenY : null],
    grid,
    options.additionalGuides,
    options.isActive,
  )

  if (pullX) {
    box.x = pullX.start
    box.props.w = pullX.size
  }
  if (pullY) {
    box.y = pullY.start
    box.props.h = pullY.size
  }
  return box
}

/** Display-only label. Do not use this as a filter or routing value. */
export { agentDisplayLabel } from './agent-display-label'

/** Exact current name for filters, DMs, and routing. */
export function agentExactName(agent: any): string {
  if (!agent) return ''
  return agent.friendly_name || (agent.id || '').replace('fleet:', '')
}

/**
 * One-time migration to the (identity, device) key. Fleet shapes created before
 * this scheme have my userId but NO deviceId, so the device-scoped
 * isMyFleetShape would orphan them — wiping a user's hand-built layout on first
 * load after the upgrade. Claim them for THIS device by stamping deviceId
 * (preserving every other prop, incl. filters) AND translating them by this
 * (identity, device)'s laneOffset, so adopted shapes share the exact same
 * offset as freshly-created ones. That uniformity is what lets the HUD undo the
 * offset with a single camera compensation and render every own shape — adopted
 * or created — in its canonical screen position. The legacy pre-device anchor is
 * dropped (the HUD recomputes the correct camera; carrying its stale pan/cameraY
 * would override the offset compensation). Run once on identity resolve;
 * history-ignored. A real migration, NOT an "empty deviceId means mine" shim.
 */
export async function adoptLegacyFleetShapes(editor: Editor): Promise<number> {
  await whenDeviceReady()
  const myId = getHumanId()
  const myDevice = getDeviceId()
  if (!myId || !myDevice) return 0
  const legacy = editor.getCurrentPageShapes().filter(
    (s: any) => FLEET_SHAPE_TYPES.has(s.type as string) && s.props?.userId === myId && !s.props?.deviceId,
  )
  const legacyAnchorId = `shape:fleet-hud-anchor--${myId.replace('fleet:', '')}`
  const newAnchorId = getMyAnchorId()
  const legacyAnchor = legacyAnchorId !== newAnchorId ? (editor.getShape(legacyAnchorId as any) as any) : null
  if (legacy.length === 0 && !legacyAnchor) return 0

  const { dx } = layoutOffset(myId, myDevice)
  const dy = laneDy(editor, myId, myDevice)
  editor.run(() => {
    for (const s of legacy) {
      editor.updateShape({
        id: s.id, type: s.type, x: (s as any).x + dx, y: (s as any).y + dy,
        props: { ...(s as any).props, deviceId: myDevice },
      } as any)
    }
    if (legacyAnchor) {
      if (legacyAnchor.isLocked) editor.updateShape({ id: legacyAnchorId as any, type: 'geo', isLocked: false })
      editor.deleteShape(legacyAnchorId as any)
    }
  }, { history: 'ignore' })
  return legacy.length
}

/** Create a fleet shape with ownership stamped. Returns the shape id, or null
 *  if identity is unresolved (shape not created). Every fleet-shape creation
 *  MUST go through this so unowned shapes can never enter the store. */
export type OwnedFleetPanelCreateInput = {
  type: string
  x: number
  y: number
  props: Record<string, any>
  id?: any
  parentId?: any
  isLocked?: boolean
  markHistoryStoppingPoint?: boolean
}

const pendingVoiceClaimShapeIds = new Set<string>()

export function markPendingVoiceClaim(shapeId: string): void {
  if (shapeId) pendingVoiceClaimShapeIds.add(String(shapeId))
}

export function consumePendingVoiceClaim(shapeId: string): boolean {
  const key = String(shapeId)
  if (!pendingVoiceClaimShapeIds.has(key)) return false
  pendingVoiceClaimShapeIds.delete(key)
  return true
}

export async function createOwnedFleetPanelShape(
  editor: Editor,
  input: OwnedFleetPanelCreateInput,
): Promise<string | null> {
  await whenDeviceReady()
  const myId = getHumanId()
  if (!myId) return null
  const myDevice = getDeviceId()
  if (!myDevice) return null
  const id = input.id ?? createShapeId()
  // Isolate this creation as its own undo step. The owned-panel creation path
  // can run on the main editor directly (e.g. a tool/agent-drag on the main
  // canvas) — without a mark, the new shape glues onto whatever the user did
  // just before (a move/resize), so one undo wrongly reverses that prior
  // operation. Mark the main editor (undo routes there) regardless of which
  // editor this create runs on.
  if (input.markHistoryStoppingPoint !== false) markMainEditorHistoryStoppingPoint(editor)
  if (input.type === 'fleet-chat') {
    markPendingVoiceClaim(id as unknown as string)
  }
  editor.createShape({
    id,
    type: input.type as any,
    parentId: input.parentId,
    x: input.x,
    y: input.y,
    isLocked: input.isLocked,
    props: { ...fleetPanelDefaultProps(input.type), ...input.props, userId: myId, deviceId: myDevice },
  } as any)
  return id as unknown as string
}

export async function createFleetShape(
  editor: Editor,
  type: string,
  x: number,
  y: number,
  props: Record<string, any>,
): Promise<string | null> {
  return createOwnedFleetPanelShape(editor, { type, x, y, props })
}

/**
 * Drop a fleet shape at the cursor, HUD-aware, then select it.
 *
 * When the HUD is active the shape must land in HUD space (where the user
 * clicked), not main-document space — the doc canvas is panned far off to the
 * side, so a page-coord placement drops the panel off-screen and it "vanishes."
 * Translate the screen point through the HUD camera so it lands under the
 * cursor. Falls back to page coords when there's no HUD. Centers the shape on
 * the cursor. Returns the new shape id, or null if
 * identity is unresolved (no shape created).
 */
export async function placeFleetShapeAtCursor(
  editor: Editor,
  type: string,
  w: number,
  h: number,
  extraProps: Record<string, any> = {},
): Promise<string | null> {
  const screen = editor.inputs.currentScreenPoint
  // `editor.inputs` is the main editor's own pointer state, so this gesture is
  // on the main canvas by construction — not a point handed in from a panel.
  return placeFleetShapeAtScreenPoint(editor, type, screen.x, screen.y, w, h, extraProps, {
    frame: frameFromHudPresence(editor, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()),
  })
}

export async function placeFleetShapeAtScreenPoint(
  editor: Editor,
  type: string,
  screenX: number,
  screenY: number,
  w: number,
  h: number,
  extraProps: Record<string, any> = {},
  /**
   * `frame` is required, and the object is required so it cannot be forgotten.
   *
   * It used to pick its own viewport — `getHudEditor() ? HUD : undefined` —
   * which answers "is the HUD open", not "which viewport projected this point".
   * Those coincide today: a gesture that reaches here starts in a fleet panel,
   * which is in the HUD viewport when the HUD is open and on the main canvas
   * when it is not. They coincide for a reason nobody wrote down, and it is a
   * second derivation of a fact the frame already carries — the same shape as
   * the ownership and type filters that were standing in for membership.
   *
   * The caller must state it, because the caller is the only one that knows
   * where the gesture came from. `frameFromHudPresence` is the honest way to
   * say "this is not a gesture from a projected panel".
   */
  options: { select?: boolean; frame: FleetInteractionFrame },
): Promise<string | null> {
  const point = clientPointToPage(editor, { x: screenX, y: screenY }, options.frame.viewportId)
  const x = point.x - w / 2
  const y = point.y - h / 2
  const id = await createFleetShape(editor, type, x, y, { w, h, ...extraProps })
  if (!id) return null
  if (options.select !== false) {
    editor.setCurrentTool('select')
    editor.select(id as TLShapeId)
  }
  return id
}

/** Delete shapes even if locked (unlock first, then delete). */
export function forceDeleteShapes(editor: Editor, ids: string[]) {
  for (const id of ids) {
    const s = editor.getShape(id as any)
    if (s?.isLocked) editor.updateShape({ id: s.id, type: s.type, isLocked: false })
  }
  editor.deleteShapes(ids as any)
}

/** Enter TLDraw select mode for direct resize/move of a fleet panel. */
export async function selectFleetShapeForLayout(editor: Editor, shape: TLShape) {
  await whenDeviceReady()
  const currentShape = editor.getShape(shape.id) ?? shape
  const myId = getHumanId()
  const myDevice = getDeviceId()
  const currentProps = ((currentShape as TLShape & { props?: FleetOwnerProps }).props ?? {}) as FleetOwnerProps
  const missingOwner = shouldRepairFleetPanelOwnership(FLEET_SHAPE_TYPES.has(currentShape.type as string), currentProps)
  if (missingOwner && myId && myDevice) {
    editor.updateShape({
      id: currentShape.id,
      type: currentShape.type,
      props: { ...currentProps, userId: myId, deviceId: myDevice },
    } as TLShapePartial)
  }
  if (currentShape.isLocked) editor.updateShape({ id: currentShape.id, type: currentShape.type, isLocked: false })
  syncFleetLayoutSelectionViewport(editor)
  withFleetLayoutSelectionIntent(currentShape.id, () => {
    editor.setCurrentTool('select')
    editor.select(currentShape.id)
    if (typeof document !== 'undefined' && FLEET_SHAPE_TYPES.has(currentShape.type as string)) {
      enterFleetLayoutMode()
    }
  })
}

/**
 * Nuke all fleet shapes and recreate the default layout.
 *
 * Idempotent by design: shapes get deterministic IDs based on user + slot,
 * so concurrent invocations (reconnect races, repeated fleet-hud-reset events)
 * target the same IDs and overwrite instead of duplicating.
 *
 * agents: list of agent objects from useFleetAgents() — used to pre-fill chat filters.
 */
let _layoutInFlight = false

export type FleetLayoutCreateReason =
  | 'created'
  | 'identity-missing'
  | 'device-missing'
  | 'layout-in-flight'
  | 'document-bounds-missing'
  | 'cleanup-failed'
  | 'no-owned-shapes-created'

export type FleetLayoutCreateResult = {
  created: boolean
  reason: FleetLayoutCreateReason
  variant: string
  userId: string
  deviceId: string
  shapeCount: number
  ownedFleetShapeCount: number
  documentPageCount: number
  documentPagesWithBounds: number
}

/** Deterministic TLDraw shape ID for a fleet layout slot. The app adapter owns
 *  TLDraw's ID factory; the layout planner only asks for slot IDs. */
function layoutSlotId(userId: string, deviceId: string, slot: string) {
  return createShapeId(`fleet-${slot}-${userId.replace('fleet:', '')}-${deviceId}`) as unknown as string
}

export async function createFleetLayout(editor: Editor, agents: any[], variant: FleetLayoutVariant = '3-col', events: any[] = []): Promise<boolean> {
  const result = await createFleetLayoutDetailed(editor, agents, variant, events)
  return result.created
}

export async function createFleetLayoutDetailed(editor: Editor, agents: any[], variant: FleetLayoutVariant = '3-col', events: any[] = []): Promise<FleetLayoutCreateResult> {
  await whenDeviceReady()
  const myId = getHumanId()
  if (!myId) return makeFleetLayoutResult(editor, variant, 'identity-missing', myId, getDeviceId())
  const myDevice = getDeviceId()
  if (!myDevice) return makeFleetLayoutResult(editor, variant, 'device-missing', myId, myDevice)
  if (_layoutInFlight) return makeFleetLayoutResult(editor, variant, 'layout-in-flight', myId, myDevice)
  _layoutInFlight = true

  try {
    return _createFleetLayoutInner(editor, agents, variant, myId, myDevice, events)
  } finally {
    _layoutInFlight = false
  }
}

function makeFleetLayoutResult(
  editor: Editor,
  variant: string,
  reason: FleetLayoutCreateReason,
  userId = getHumanId(),
  deviceId = getDeviceId(),
): FleetLayoutCreateResult {
  const shapes = editor.getCurrentPageShapes()
  const documentPages = shapes.filter(isDocumentPageShape)
  let pagesWithBounds = 0
  for (const page of documentPages) {
    if (editor.getShapePageBounds(page.id)) pagesWithBounds++
  }
  const ownedFleetShapeCount = userId && deviceId
    ? shapes.filter(s => isFleetShapeForOwnerKey(s, userId, deviceId)).length
    : 0
  return {
    created: reason === 'created',
    reason,
    variant,
    userId: userId || '',
    deviceId: deviceId || '',
    shapeCount: shapes.length,
    ownedFleetShapeCount,
    documentPageCount: documentPages.length,
    documentPagesWithBounds: pagesWithBounds,
  }
}

function _createFleetLayoutInner(editor: Editor, agents: any[], variant: string, myId: string, myDevice: string, events: any[] = []): FleetLayoutCreateResult {
  const docBounds = getFleetLayoutDocumentBounds(editor, variant)
  if (!docBounds) {
    console.warn('[FleetLayout] Refusing to create default layout before document page bounds are ready')
    return makeFleetLayoutResult(editor, variant, 'document-bounds-missing', myId, myDevice)
  }

  const existing = editor.getCurrentPageShapes().filter(s => isFleetShapeForOwnerKey(s, myId, myDevice))
  const existingChatFilters = existing
    .filter(shape => String(shape.type) === 'fleet-chat')
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map(shape => (shape.props as { filter?: FleetChatFilter }).filter || [])
  try {
    editor.run(() => {
      if (existing.length > 0) forceDeleteShapes(editor, existing.map(s => s.id as string))

      const anchorId = getAnchorIdForOwnerKey(myId, myDevice)
      const anchor = editor.getShape(anchorId as any)
      if (anchor) {
        if (anchor.isLocked) editor.updateShape({ id: anchorId as any, type: 'geo', isLocked: false })
        editor.deleteShape(anchorId as any)
      }
      const proxy = editor.getCurrentPageShapes().find(s => s.id === 'shape:fleet-hud-proxy')
      if (proxy) editor.deleteShape(proxy.id)
    }, { history: 'ignore' })
  } catch (e) {
    console.warn('[FleetLayout] Refusing to create default layout after cleanup failed', e)
    return makeFleetLayoutResult(editor, variant, 'cleanup-failed', myId, myDevice)
  }

  editor.run(() => {
    const layoutPlan = planFleetLayoutShapes(buildFleetLayoutPlanInput({
      editor,
      agents,
      variant,
      myId,
      myName: getHumanName(),
      myDevice,
      docBounds,
      events,
      existingChatFilters,
      makeSlotId: slot => layoutSlotId(myId, myDevice, slot),
    }))
    editor.createShapes(layoutPlan.shapes as any)
    // Choosing a layout replaces the permanent lines, including with none.
    writePermanentGuides(myId, myDevice, layoutPlan.permanentGuides)
    if (layoutPlan.dispatchHudReset) {
      dispatchFleetHudReset()
    }
  })

  dispatchFleetHudReset()
  const result = makeFleetLayoutResult(editor, variant, 'created', myId, myDevice)
  return result.ownedFleetShapeCount > 0
    ? result
    : makeFleetLayoutResult(editor, variant, 'no-owned-shapes-created', myId, myDevice)
}
