/**
 * SlidesNavigator — touch-friendly slide navigation for spatial canvas slides.
 *
 * Features:
 * - Next/prev buttons (44px+ tap targets)
 * - Fragment advancement within slides before moving to next
 * - Swipe gesture support (horizontal)
 * - Slide counter display
 * - Animated camera transitions between slides
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { stopEventPropagation, useValue, type Editor, type TLViewportId } from 'tldraw'
import { DECK_STEP_EVENT, keepDeckPresentation, postDeckNavActive, releaseDeckPresentation, setDeckNavActive, slideIframe, type DeckStep } from './deckNavHandshake'
import { isLinearizeRequested, runQueryTriggeredLinearize } from './linearizeDeckExport'
import { DECK_FRAME_OUTSET, deckLayout, documentForFit, fitZoomForBox, slideCamera, withMeasuredHeights, type DeckSlideRect } from './loaders/deckLayout'
import type { SvgDocument } from './svgDocumentLoader'
import { isDeckWritingShape, reconcileDeckWritingShape, writingLayoutForDocument } from './loaders/deckWriting'
import { nonDeckDocumentInView, spatialDeckStripInView } from './shapes/document-pages'
import { getFleetLayoutDocumentBounds } from './shapes/fleet-layout-context'
import { isTwoMarginLayoutShape } from './shapes/fleet-layout-plan'
import { isMyFleetShape } from './shapes/fleet-ownership'
import { turnFleetPanels } from './shapes/fleet-layout-wrap'
import { dispatchFleetHudReset } from './wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from './wm/fleet-hud-layer'
import { suppressFleetHudCameraTracking } from './wm/fleet-hud-state'
import { broadcastSlideFragment, broadcastSlideIndex, onSlideFragment, onSlideIndex } from './useYjsSync'
import { getRole } from './viewerRole'
import { PAGES_FROM } from './activeConfig'
import { lintFlagsSurfaceAllowed } from './deck-lint-flags.mjs'
import { useSlideLintIndicators } from './DeckLintFlags'
import { DeckWorkflowControls } from './DeckWorkflow'
import { DeckRConsole } from './DeckRConsole'
import { DeckNavControls, GhostDeckClicker, type GhostClickerAnchor } from './DeckNavControls'
import { penWheelClicker } from './tools/penToolWheel'
import { deckNavContainerStyle } from './deckNavStyle'
import {
  deckPositionKey,
  fragmentKeyForReport,
  fragmentKeyForSlide,
  nextSlideAction,
  prevSlideAction,
  resolveInitialSlide,
  retreatStep,
} from './slidesFragmentState'
import {
  buildDeckOutlineSlides,
  postFragmentGoto,
  postFragmentStep,
  postSlideGoto,
  readStoredSlide,
  storeSlide,
  useDeckKeys,
} from './deckProtocol'

/** The ghost control that sits under the pen wheel's lift point, per step. */
const GHOST_ANCHOR: Record<DeckStep, GhostClickerAnchor> = {
  next: 'advance', prev: 'prev-fragment', 'slide-next': 'next-slide', 'slide-prev': 'prev-slide',
}

interface SlidesNavigatorProps {
  editor: Editor
  document: SvgDocument
  /**
   * The navigator is embedded in a larger document (a deck inside a book)
   * rather than owning the view. It mounts chrome only: no initial camera
   * move, no session resume write, no canvas recolor — the reader is already
   * on the deck, and the deck behaves like every other page around it.
   */
  embedded?: boolean
  /**
   * The deck is another project's, brought forward by a link. The link put
   * that deck's own Reveal on the slide it names, so that is the slide the
   * controls start on.
   */
  linked?: boolean
}
// For a linked deck Reveal is the authority on its own slide: the link put it
// there, and it opened in scroll view, whose layout is not the build's strip
// the canvas boxes model. The controls follow Reveal's reports; nothing maps
// the camera to a slide or sends that deck a slide from geometry.

/**
 * The control box for the slide the deck's own Reveal is on, or -1 when its
 * frame is not ready or the slide is not one of the boxes. The frame is the
 * app's own (same origin), so this reads Reveal rather than asking it.
 */
function revealSlideIndex(shapeId: string | undefined, boxes: { indexh?: number; indexv?: number }[]): number {
  if (!shapeId) return -1
  let indices: { h?: number; v?: number } | null = null
  try {
    const reveal = (slideIframe(shapeId)?.contentWindow as (Window & {
      Reveal?: { isReady?: () => boolean; getCurrentSlide?: () => Element | undefined; getIndices?: (slide?: Element) => { h?: number; v?: number } }
    }) | null | undefined)?.Reveal
    // The slide's own address. In scroll view the argumentless getIndices()
    // answers the page position, which is not the slide's h/v.
    const slide = reveal?.isReady?.() ? reveal.getCurrentSlide?.() : undefined
    indices = slide ? reveal?.getIndices?.(slide) ?? null : null
  } catch { indices = null }
  if (!indices || typeof indices.h !== 'number') return -1
  return boxes.findIndex(box => box.indexh === indices!.h && (box.indexv ?? 0) === (indices!.v ?? 0))
}

// Fragment state per slide. A deck shares ONE shapeId across every slide, so the
// key is shape + reveal address (see slidesFragmentState); one shape per slide
// documents keep the plain shapeId key.
const fragmentState = new Map<string, { total: number; current: number }>()

function fragmentKeyForBox(box: { shapeId: string; indexh?: number; indexv?: number }): string {
  return fragmentKeyForSlide(box.shapeId, box.indexh, box.indexv)
}

/** Navigate camera to center on a specific slide */
/**
 * A deck is ONE page shape carrying every slide, so a slide is an address in it
 * rather than a page of its own. `deckLayout` holds the rect per address; the
 * old per-page path stays for anything that still arrives as separate pages.
 */
function slideBoxes(document: SvgDocument) {
  const deck = document.deckLayout?.rects
  const base = document.pages[0]
  if (deck?.length && base) {
    return deck.map(r => ({
      x: base.bounds.x + r.x,
      y: base.bounds.y + r.y,
      width: r.width,
      height: r.height,
      shapeId: base.shapeId,
      indexh: r.indexh,
      indexv: r.indexv,
      title: r.title,
      isSection: r.isSection,
      fragments: r.fragments,
    }))
  }
  return document.pages.map(page => ({
    x: page.bounds.x,
    y: page.bounds.y,
    width: page.width,
    height: page.height,
    shapeId: page.shapeId,
    indexh: undefined as number | undefined,
    indexv: undefined as number | undefined,
    title: undefined as string | undefined,
    isSection: undefined as boolean | undefined,
    fragments: undefined as DeckSlideRect['fragments'],
  }))
}

function navigateToSlide(editor: Editor, document: SvgDocument, index: number, animate = true): { x: number; y: number; z: number } | null {
  const page = slideBoxes(document)[index]
  if (!page) return null
  const vp = editor.getViewportScreenBounds()
  // Zoom from the authored slide box, padded so the parent-drawn frame has
  // breathing room (measured: exact-fitting put the title at the viewport
  // edge). A grown slide keeps that zoom and starts at the top of the view
  // (slideCamera). The slideless fallback box is the whole strip with no
  // frame in it, so it fits exactly as before.
  const pad = document.deckLayout?.rects?.length ? DECK_FRAME_OUTSET : 0
  const target = slideCamera(vp, page, document.deckLayout?.rects?.length ? document.deckLayout.slideHeight : undefined, pad)
  // Keep reveal's own address in step, so fragments and anything reading
  // getIndices() answer for the slide the camera is actually on.
  if (page.indexh !== undefined) postSlideGoto(page.shapeId, page)
  if (animate) {
    editor.setCamera(target, { animation: { duration: 350 } })
  } else {
    editor.setCamera(target)
  }
  if (page.indexh !== undefined) keepDeckPresentation(editor, page.shapeId, document.pages[0].shapeId)
  return target
}

function getDeckSyncShapeId(document: SvgDocument): string | null {
  return document.pages[0]?.shapeId ?? null
}

/** The slide under a canvas point, for an embedded navigator that takes the slide in view rather than navigating to one. */
function slideIndexAtPoint(document: SvgDocument, point: { x: number; y: number }): number {
  const boxes = slideBoxes(document)
  const i = boxes.findIndex(b => point.x >= b.x && point.x <= b.x + b.width && point.y >= b.y && point.y <= b.y + b.height)
  return i >= 0 ? i : 0
}

/** The address a fragment key carries, for keys of the form `shapeId#h,v`. */
function addressFromKey(key: string): { indexh?: number; indexv?: number } | undefined {
  const hash = key.lastIndexOf('#')
  if (hash < 0) return undefined
  const [h, v] = key.slice(hash + 1).split(',')
  const indexh = Number.parseInt(h, 10)
  if (!Number.isFinite(indexh)) return undefined
  return { indexh, indexv: Number.parseInt(v, 10) || 0 }
}

function reconcileFragment(shapeId: string, key: string, targetCurrent: number): boolean {
  const fs = fragmentState.get(key)
  if (!fs) return false
  const delta = targetCurrent - fs.current
  if (delta === 0) return true
  const direction = delta > 0 ? 'next' : 'prev'
  // Reconciliation steps the slide the key names, for the same reason the
  // controls do: the deck's own idea of "current" does not survive a layout.
  const at = addressFromKey(key)
  let sent = false
  for (let i = 0; i < Math.abs(delta); i++) {
    sent = postFragmentStep(shapeId, direction, at) || sent
  }
  return sent
}

function resetSlideFragmentsToStart(box: { shapeId: string; indexh?: number; indexv?: number }): void {
  const key = fragmentKeyForBox(box)
  const fs = fragmentState.get(key)
  if (!fs || fs.current <= 0) return
  let sent = true
  for (let i = 0; i < fs.current; i++) {
    sent = postFragmentStep(box.shapeId, 'prev', box) && sent
  }
  if (sent) fragmentState.set(key, { ...fs, current: 0 })
}

/**
 * Decks that have landed in this page load, by navigator identity. The landing
 * (?slide, or the stored resume position) is where a deck opens. The navigator
 * mounts again when the presenter controls move to a deck a link brought
 * forward and back, and coming back is not opening the deck again.
 */
const landedDecks = new Set<string>()

export function SlidesNavigator({ editor, document, embedded = false, linked = false }: SlidesNavigatorProps) {
  const writingInView = useValue(`deck-writing-in-view-${document.name}`, () => {
    const viewed: unknown = spatialDeckStripInView(editor)?.shape
    return isDeckWritingShape(viewed) && viewed.meta.canonicalDeckShapeId === document.pages[0]?.shapeId
  }, [editor, document])
  // A deck is one document of its project. While the reader is at another one
  // -- a Markdown column, a chapter -- the deck's controls, keys and canvas
  // recolor are not theirs: the navigator stays mounted, keeping the deck's
  // reported layout and fragment state for the return, and does nothing.
  // Empty canvas (a writer's side margin, the moment before the store
  // hydrates) is still the deck's. Embedded navigators are mounted only while
  // their deck is in view, so they never need this.
  const away = useValue(`deck-away-${document.name}`, () => {
    if (embedded) return false
    const strip = spatialDeckStripInView(editor)?.shape
    if (strip) {
      const own = document.pages[0]?.shapeId
      return !(strip.id === own || (isDeckWritingShape(strip) && (strip as { meta: { canonicalDeckShapeId?: unknown } }).meta.canonicalDeckShapeId === own))
    }
    return nonDeckDocumentInView(editor)
  }, [editor, document, embedded])
  const [currentSlide, setCurrentSlide] = useState(0)
  const [fragmentInfo, setFragmentInfo] = useState<{ current: number; total: number } | null>(null)
  /** Bumped each time the deck announces itself, i.e. once per deck frame load. */
  const [deckLoads, setDeckLoads] = useState(0)

  const pendingFragmentsRef = useRef(new Map<string, { current: number; resume?: boolean }>())
  const resumedFragmentKeysRef = useRef(new Set<string>())
  const applyingRemoteFragmentRef = useRef(false)
  const applyingRemoteSlideRef = useRef(false)
  // The viewer's current slide key for incoming fragment sync (no address on
  // the wire, so the slide being shown is the one the signal is for).
  const currentKeyRef = useRef<string | null>(null)
  // The slide list the DECK reported (`tlda-deck-extent`), carrying measured
  // heights; null until the frame reports. This is the one source of slide
  // rects for both arrangements: the injector positions `.scroll-page` p with
  // the rect whose index is p, so these rects are where the slides physically
  // are. The parsed list from the build only seeds the geometry until this
  // arrives.
  const reportedRectsRef = useRef<DeckSlideRect[] | null>(null)
  const writingRectsRef = useRef<DeckSlideRect[] | null>(null)
  const pendingWritingFragmentRef = useRef<{ index: number; current: number } | null>(null)
  // What the mount init resolved the landing request against: the totalSlides
  // in scope, and whether measured rects were in yet. A landing resolved
  // before the deck's real layout was in (total clamped against the single
  // page shape, or the aim converted against fallback geometry) must be
  // re-resolved when that layout arrives — the ?slide link names a manifest
  // row, and the fallback must not decide which slide it lands on. Null until
  // the init resolves, and stays null when embedded (no resolution happens).
  const landingResolvedRef = useRef<{ total: number; rects: boolean } | null>(null)
  // Heights the camera last fitted; refit only when these move.
  const lastFitHeightsRef = useRef<number[] | null>(null)
  // The camera the navigator last asked for. A settle refit only moves the
  // camera when it is still there: if the user has panned since — to see the
  // HUD band above the deck, or for any other reason — the settle must not
  // snap the framing back. That snap is what puts the deck under the
  // stationary HUD and the band on the content: the refit moves the camera
  // (pan and zoom together) while the HUD's zoom-rebase holds the band fixed
  // on screen, so every rebuild re-overlaps them. Null until the first
  // navigation, so the first refit always proceeds.
  const lastNavTargetRef = useRef<{ x: number; y: number; z: number } | null>(null)
  // Set when the deck's reported page list and the build's parsed list
  // disagree on how many slides there are. Shown beside the counter and
  // logged with both counts rather than absorbed: a disagreement means the
  // build predicted a slide list the deck did not produce, and every rect
  // after the first difference belongs to a different slide.
  const [rectSourceMismatch, setRectSourceMismatch] = useState<{ reported: number; parsed: number } | null>(null)
  const warnedMismatchRef = useRef<string | null>(null)
  // A reported list belongs to the deck that reported it. When the navigator
  // is handed a different deck while mounted, the previous deck's page list
  // must not stand in for the new one: it would place the new deck's slides
  // on the old one's rects and give the counter the old one's total. Dropped
  // during render rather than in an effect, so no render ever reads it for
  // the wrong deck. The `document` prop can also change identity WITHOUT
  // changing decks (a parent memo rebuilt with an equal-content object), so
  // the test is the deck's own identity, not object identity.
  const deckIdentity = `${document.name} ${document.pages[0]?.shapeId ?? ''}`
  const deckIdentityRef = useRef<string | null>(null)
  if (deckIdentityRef.current !== deckIdentity) {
    deckIdentityRef.current = deckIdentity
    reportedRectsRef.current = null
    writingRectsRef.current = null
    warnedMismatchRef.current = null
  }
  // The build's prediction of the slide list. It decides the geometry only
  // until the deck reports, and it is what the reported list is checked
  // against.
  const parsedSlideCount = document.deckLayout?.rects?.length || document.pages.length
  const presentationShapeId = document.pages[0]?.shapeId ?? ''
  useEffect(() => () => releaseDeckPresentation(editor, presentationShapeId), [editor, presentationShapeId])
  // The Deck arrangement's slide boxes, laid out on the deck's reported list.
  // `deckLoads` is a dependency because the extent handler fills the ref and
  // bumps that counter in the same tick, so this is rebuilt exactly when the
  // reported list changes.
  const previewBoxes = useCallback(
    () => slideBoxes(documentForFit(document, reportedRectsRef.current)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deckLoads tracks reportedRectsRef
    [document, deckLoads],
  )
  // Compare the deck's reported slide count with the build's parsed count and
  // report any disagreement. Called with every extent; the warn is emitted
  // once per distinct pair, because the extent re-posts whenever a height
  // settles and a repeated identical warning is noise, not new information.
  const noteRectSources = useCallback((reported: number) => {
    const parsed = document.deckLayout?.rects?.length ?? 0
    if (parsed === 0 || reported === parsed) {
      warnedMismatchRef.current = null
      setRectSourceMismatch(current => (current === null ? current : null))
      return
    }
    setRectSourceMismatch(current =>
      current && current.reported === reported && current.parsed === parsed
        ? current
        : { reported, parsed },
    )
    const key = `${document.name} ${reported} ${parsed}`
    if (warnedMismatchRef.current === key) return
    warnedMismatchRef.current = key
    console.warn(
      '[SlidesNavigator] Deck slide list disagrees with the build manifest; slide rects come from the deck',
      {
        project: document.name,
        slidesReportedByDeck: reported,
        slidesParsedFromBuild: parsed,
        observedAt: new Date().toISOString(),
      },
    )
  }, [document])
  const controlBoxes = useCallback(() => {
    const viewed: unknown = spatialDeckStripInView(editor)?.shape
    if (isDeckWritingShape(viewed) && viewed.meta.canonicalDeckShapeId === document.pages[0]?.shapeId) {
      return (writingRectsRef.current || writingLayoutForDocument(document)?.rects || []).map(rect => ({
        ...rect, x: viewed.x + rect.x, y: viewed.y + rect.y, shapeId: viewed.id,
      }))
    }
    return previewBoxes()
  }, [editor, document, previewBoxes])
  // Counted from the boxes the controls step through, so Writing's count comes
  // from Writing's own slide list rather than the preview's.
  const totalSlides = controlBoxes().length || parsedSlideCount
  useEffect(() => {
    const here = controlBoxes()[currentSlide]
    currentKeyRef.current = here ? fragmentKeyForBox(here) : null
  }, [controlBoxes, currentSlide, writingInView])

  // Panning and source-editor scrolling also select a slide. Keep Next and
  // the counter on the slide in view without refitting the reader's camera.
  useEffect(() => {
    if (linked) return
    let camera = editor.getCamera()
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = editor.store.listen(() => {
      const next = editor.getCamera()
      if (next.x === camera.x && next.y === camera.y && next.z === camera.z) return
      camera = next
      clearTimeout(timer)
      timer = setTimeout(() => {
        const vp = editor.getViewportPageBounds()
        const x = (vp.minX + vp.maxX) / 2
        const y = (vp.minY + vp.maxY) / 2
        const viewed: unknown = spatialDeckStripInView(editor)?.shape
        const writing = isDeckWritingShape(viewed) && viewed.meta.canonicalDeckShapeId === document.pages[0]?.shapeId ? viewed : null
        const boxes = writing
          ? (writingRectsRef.current || writingLayoutForDocument(document)?.rects || []).map(rect => ({
              ...rect, x: writing.x + rect.x, y: writing.y + rect.y, shapeId: writing.id,
            }))
          : previewBoxes()
        // The writing HUD sits in a side margin; the viewport center can be
        // beside the strip while its vertical reading position is unambiguous.
        const index = writing
          ? boxes.reduce((best, box, i) => {
              const distance = (b: typeof box) => Math.abs(y - Math.max(b.y, Math.min(y, b.y + b.height)))
              return best < 0 || distance(box) < distance(boxes[best]) ? i : best
            }, -1)
          : boxes.findIndex(b => x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height)
        if (index < 0) return
        const box = boxes[index]
        setFragmentInfo(fragmentState.get(fragmentKeyForBox(box)) ?? null)
        if (index === currentSlide) return
        if (boxes[currentSlide]) resetSlideFragmentsToStart(boxes[currentSlide])
        setCurrentSlide(index)
        storeSlide(deckPositionKey(document.name), index)
        if (box.indexh !== undefined) postSlideGoto(box.shapeId, box)
      }, 100)
    })
    return () => { unsubscribe(); clearTimeout(timer) }
  }, [editor, document, currentSlide, previewBoxes, linked])
  // Re-assert the selected address once the deck can hear it.
  //
  // The mount-time goto cannot land: measured on a fresh load, it reaches the
  // deck frame while `Reveal` is undefined and `.slides` still has no sections,
  // so no listener exists to receive it. Nothing re-sends it — `navKey` only
  // changes with `totalSlides`, and `deckLayout` is already present at mount —
  // so the camera sits on the selected slide while the deck stays on its first.
  // That slide then never reports its fragments, and Next walks past them.
  //
  // `tlda-deck-extent` is emitted by the wrapper-aware path, so its arrival
  // proves both that the strip exists and that the frame's handler is live.
  // (`tlda-slide-ready` is a 150ms timer and proves neither.) The announce
  // retry stops on success, but settle re-posts re-fire it when heights move
  // (bridge: load, fonts, lazy figures) -- so this DOES fire after mount, and
  // the goto re-send stays safe by being idempotent (same address).
  //
  // Address plus refit: the extent also carries settled heights, so a layout
  // grown since mount re-fits the current slide. Height-gated below: an
  // unchanged layout moves nothing, and fragment state is untouched. Framing-
  // gated too: a user pan since the last navigation keeps the grown rects but
  // skips the camera move, so settle never snaps their framing back.
  useEffect(() => {
    const onDeckExtent = (e: MessageEvent) => {
      if (e.data?.type !== 'tlda-deck-extent') return
      const writing: unknown = editor.getShape?.(e.data.shapeId)
      if (isDeckWritingShape(writing) && writing.meta.canonicalDeckShapeId === document.pages[0]?.shapeId) {
        const frame = slideIframe(writing.id)
        if (!frame?.contentWindow || e.source !== frame.contentWindow) return
        if (!Array.isArray(e.data.slides) || !(e.data.width > 0) || !(e.data.height > 0)) return
        const layout = deckLayout(withMeasuredHeights(e.data.slides), { width: e.data.width, height: e.data.height, mode: 'vertical', gap: 1 })
        writingRectsRef.current = layout.rects
        noteRectSources(layout.rects.length)
        setDeckLoads(n => n + 1)
        const pending = pendingWritingFragmentRef.current
        // A reopened Writing frame has no pending Preview-to-Writing click.
        // Reassert its selected address and fragments when it can hear us,
        // without refitting the camera or addressing an offscreen Writing view.
        const at = layout.rects[pending?.index ?? currentSlide]
        if (at && (pending || spatialDeckStripInView(editor)?.shape.id === writing.id)) {
          const current = pending?.current ?? fragmentState.get(fragmentKeyForSlide(writing.id, at.indexh, at.indexv))?.current ?? 0
          frame.contentWindow.postMessage({ type: 'tlda-slide-goto', indexh: at.indexh, indexv: at.indexv }, '*')
          frame.contentWindow.postMessage({ type: 'tlda-fragment-goto', indexh: at.indexh, indexv: at.indexv, current }, '*')
          pendingWritingFragmentRef.current = null
        }
        return
      }
      const extentSlides = Array.isArray(e.data.slides) ? e.data.slides : []
      const hasMeasuredHeights = extentSlides.some(
        (s: { contentHeight?: unknown }) => typeof s?.contentHeight === 'number' && s.contentHeight > 0,
      )
      const unmeasuredReloadExtent =
        reportedRectsRef.current !== null &&
        reportedRectsRef.current.length === extentSlides.length &&
        !hasMeasuredHeights
      const freshLayout = (
        extentSlides.length > 0 &&
        typeof e.data.width === 'number' && e.data.width > 0 &&
        typeof e.data.height === 'number' && e.data.height > 0 &&
        !unmeasuredReloadExtent
      )
        ? deckLayout(withMeasuredHeights(extentSlides), {
            width: e.data.width,
            height: e.data.height,
          })
        : null
      if (freshLayout) {
        reportedRectsRef.current = freshLayout.rects
      }
      const box = previewBoxes()[currentSlide]
      if (!box || box.indexh === undefined) return
      if (e.data.shapeId !== box.shapeId) return
      // The same shape can be rendered in a clip panel over the same store, and
      // both copies report the same shapeId. Take the extent only from the frame
      // the navigator drives, so another copy's load cannot steer the canvas.
      const frame = slideIframe(box.shapeId)
      if (!frame?.contentWindow || e.source !== frame.contentWindow) return
      // A linked deck is on the slide its Reveal is on; re-addressing it here
      // would send the slide this navigator guessed before the deck reported.
      if (!linked) frame.contentWindow.postMessage(
        { type: 'tlda-slide-goto', indexh: box.indexh, indexv: box.indexv ?? 0 }, '*',
      )
      // This frame is newly up, so anything holding a reference to its document
      // is holding the previous one.
      setDeckLoads(n => n + 1)
      // Take the grown rectangles when the extent carries measured heights, and
      // re-place the current slide: the camera placed authored rects at mount,
      // and a slide that has grown since starts at the top of the view rather
      // than centred (slideCamera). The zoom does not change with the height.
      // Without animation -- a jump to the correct place, not a new motion.
      //
      // Only when the camera is still where the navigator put it. If the user
      // has panned since the last navigation, the settle keeps the grown
      // rects (so the next navigation fits them) but leaves the camera alone:
      // snapping back would discard their framing and, worse, move the deck
      // under the stationary HUD. A grown slide may clip until they pan or
      // navigate, which is the framing being theirs rather than the
      // navigator's.
      if (freshLayout) {
        const layout = freshLayout
        // The deck has spoken. Check its list against the build's prediction
        // and surface any disagreement; nothing below silently prefers the
        // prediction.
        const reportedTotal = layout.rects.length
        noteRectSources(reportedTotal)
        // An index is a position in the reported list from here on. A
        // reported list SHORTER than the parsed one would otherwise leave the
        // selected index past its end, where every box lookup answers
        // undefined: Advance would stop doing anything while the counter
        // still showed slides to go, and the camera would never move again.
        // Clamp it here, where the real length is known, so no caller
        // downstream has to defend against a hole. A reported list LONGER
        // than the parsed one needs nothing -- the extra positions are in
        // range and reachable the moment the total below comes from this
        // array.
        const inRangeSlide = Math.min(Math.max(currentSlide, 0), Math.max(0, reportedTotal - 1))
        if (inRangeSlide !== currentSlide) {
          setCurrentSlide(inRangeSlide)
          storeSlide(deckPositionKey(document.name), inRangeSlide)
        }
        // The init may have resolved the landing before this layout existed:
        // totalSlides then clamped against the single page shape, or the aim
        // converted against fallback rects. Re-resolve the same request
        // (?slide link first, stored position second) against the now-real
        // total so the manifest row the link names owns the index; the aim
        // below then fits the rects this extent carried. The index correction
        // is state and applies even if the camera has been moved since; only
        // the camera motion keeps the user's framing.
        const landing = landingResolvedRef.current
        // Against the reported total, not the closure's: this handler is the
        // thing that learns the real count, so reading it from the extent in
        // hand is the only reading that cannot be stale. Only re-resolve the
        // initial ?slide / stored landing before the first real deck layout
        // arrives (!landing.rects); once landed, a later rebuild changing
        // reportedTotal must keep the presenter on their current slide rather
        // than jumping back to an old ?slide query parameter.
        const initialLandingPending = !!landing && !landing.rects
        let aimIndex = inRangeSlide
        if (initialLandingPending) {
          const positionKey = deckPositionKey(document.name)
          aimIndex = resolveInitialSlide(
            new URLSearchParams(window.location.search).get('slide'),
            readStoredSlide(positionKey),
            reportedTotal,
          )
          landingResolvedRef.current = { total: reportedTotal, rects: true }
          setCurrentSlide(aimIndex)
          storeSlide(positionKey, aimIndex)
        } else if (landing && landing.total !== reportedTotal) {
          landingResolvedRef.current = { total: reportedTotal, rects: true }
        }
        const heights = layout.rects.map(r => r.height)
        lastFitHeightsRef.current = heights
        // Updating slides (rebuild adding/removing slides or changing measured
        // slide heights) must never move the user's canvas viewport. Only the
        // initial pre-layout landing (!landing.rects at mount) may adjust the
        // camera when the resolved initial slide index changed or mount had no
        // deckLayout rects yet, and only if the camera is still at the
        // navigator's mount target.
        if (initialLandingPending) {
          const target = lastNavTargetRef.current
          const cam = editor.getCamera()
          const userMovedCamera = target === null || (
            Math.abs(cam.x - target.x) > 0.5 ||
            Math.abs(cam.y - target.y) > 0.5 ||
            Math.abs(cam.z - target.z) > 1e-3
          )
          // A reloaded preview frame can announce after a Writing jump. Its
          // measured sizes must not pull that view back into the preview.
          const viewed: unknown = spatialDeckStripInView(editor)?.shape
          const viewingWriting = isDeckWritingShape(viewed) && viewed.meta.canonicalDeckShapeId === document.pages[0]?.shapeId
          if (!userMovedCamera && !viewingWriting && (aimIndex !== currentSlide || !document.deckLayout?.rects?.length)) {
            const fittedDocument = documentForFit(document, layout.rects)
            const refit = navigateToSlide(editor, fittedDocument, aimIndex, false)
            if (refit) {
              lastNavTargetRef.current = refit
            }
          }
        }
      }
    }
    window.addEventListener('message', onDeckExtent)
    return () => window.removeEventListener('message', onDeckExtent)
  }, [document, currentSlide, editor, previewBoxes, noteRectSources, linked])

  // Listen for fragment state reports from iframes
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === 'tlda-fragment-state') {
        const { shapeId, current, total } = e.data
        // Only the frame on the canvas speaks for the deck's fragment state; a
        // staging frame's report must not overwrite it before it is committed.
        const reporting = slideIframe(shapeId)
        if (e.source && reporting?.contentWindow && e.source !== reporting.contentWindow) return
        const boxes = controlBoxes()
        let selected = currentSlide
        if (linked && reporting && shapeId === document.pages[0]?.shapeId && typeof e.data.indexh === 'number') {
          const index = boxes.findIndex(box => box.indexh === e.data.indexh && (box.indexv ?? 0) === (e.data.indexv ?? 0))
          if (index >= 0 && index !== selected) {
            selected = index
            setCurrentSlide(index)
          }
        }
        const key = fragmentKeyForReport(e.data, boxes.some(b => b.indexh !== undefined))
        const storageKey = `${deckPositionKey(document.name)}:fragment:${key}`
        // The iframe's first report after a browser reload starts at zero.
        // Resume this tab's step through the existing reconciliation path,
        // before that transient report can replace the saved step. Later zero
        // reports are real backwards navigation and must be saved as zero.
        if (!embedded && !resumedFragmentKeysRef.current.has(storageKey)) {
          resumedFragmentKeysRef.current.add(storageKey)
          const saved = Number.parseInt(readStoredSlide(storageKey) ?? '', 10)
          if (Number.isFinite(saved) && getRole() !== 'viewer' &&
              !new URLSearchParams(window.location.search).has('slide') &&
              !pendingFragmentsRef.current.has(key)) {
            pendingFragmentsRef.current.set(key, { current: Math.max(0, Math.min(saved, total)), resume: true })
          }
        }
        fragmentState.set(key, { total, current })
        const pending = pendingFragmentsRef.current.get(key)
        if (pending && pending.current !== current) {
          if (pending.resume && reporting?.contentWindow) {
            // Readiness can report zero more than once. An absolute goto is
            // idempotent; repeating a relative Next could overshoot the step.
            reporting.contentWindow.postMessage({ type: 'tlda-fragment-goto', ...addressFromKey(key), current: pending.current }, '*')
            return
          }
          if (reconcileFragment(shapeId, key, pending.current)) return
        }
        pendingFragmentsRef.current.delete(key)
        if (!embedded) storeSlide(storageKey, current)
        const here = boxes[selected]
        if (here && key === fragmentKeyForBox(here)) {
          setFragmentInfo({ current, total })
          if (!applyingRemoteFragmentRef.current && getRole() === 'presenter') {
            broadcastSlideFragment(shapeId, current, total)
          }
        }
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [currentSlide, controlBoxes, document, embedded, linked])

  useEffect(() => {
    return onSlideFragment((signal) => {
      if (getRole() !== 'viewer') return
      const key = currentKeyRef.current ?? signal.shapeId
      applyingRemoteFragmentRef.current = true
      pendingFragmentsRef.current.set(key, { current: signal.current })
      const applied = reconcileFragment(signal.shapeId, key, signal.current)
      if (applied) {
        const fs = fragmentState.get(key)
        if (fs) {
          setFragmentInfo({ current: signal.current, total: signal.total })
        }
      }
      setTimeout(() => { applyingRemoteFragmentRef.current = false }, 250)
    })
  }, [])

  // The `document` prop can change identity without changing decks (a parent
  // memo rebuilt with an equal-content object). Re-running initial navigation
  // then would reset the reader to slide 1 on an arbitrary re-render — the
  // story-2 nondeterministic counter resets. Navigate only when the deck
  // identity actually changes; the opacity repair and mode class still run
  // every time.
  const initialNavKeyRef = useRef<string | null>(null)
  const linearizedKeyRef = useRef<string | null>(null)
  // On mount: fix stale opacity and navigate to the first page
  useEffect(() => {
    for (let i = 0; i < document.pages.length; i++) {
      const page = document.pages[i]
      const shape = editor.store.get(page.shapeId)
      if (!shape) continue
      const updates: Record<string, unknown> = {}
      if (shape.opacity !== 1) updates.opacity = 1
      if (Object.keys(updates).length > 0) {
        editor.store.update(page.shapeId, (s) => ({ ...s, ...updates }))
      }
    }
    // The handshake: this navigator's presence is what hides the deck's native
    // controls. Mounting claims the deck; unmounting releases it back to native.
    const deckShapeId = document.pages[0]?.shapeId ?? ''
    if (deckShapeId) {
      setDeckNavActive(deckShapeId, true)
      postDeckNavActive(deckShapeId, true)
    }
    const navKey = `${document.name} ${document.pages[0]?.shapeId ?? ''}`
    // ?linearize=1 runs the client-side export once per deck identity: the
    // clone walks its own copy, so this fires without waiting on the live
    // deck's load state. No visuals — the file downloads and the outcome
    // lands on window.__tldaLinearizeResult for agents to read.
    const linearizeKey = `${navKey} linearize`
    if (isLinearizeRequested() && linearizedKeyRef.current !== linearizeKey) {
      const deckSrc = document.pages[0]?.src
      if (deckSrc) {
        linearizedKeyRef.current = linearizeKey
        void runQueryTriggeredLinearize(deckSrc, document.name)
      }
    }
    if (initialNavKeyRef.current !== navKey) {
      initialNavKeyRef.current = navKey
      if (embedded) {
        // The reader is already on the deck — take the slide in view and move
        // nothing. A linked deck's slide is the one the link put its Reveal on:
        // this navigator mounts once that deck's build has loaded, which can be
        // after the camera has stopped, so the tracker below never runs, and the
        // canvas point would be read against the build's predicted strip rather
        // than the frame the link positioned the camera by.
        const atReveal = linked
          ? revealSlideIndex(document.pages[0]?.shapeId, slideBoxes(documentForFit(document, reportedRectsRef.current)))
          : -1
        const vp = editor.getViewportPageBounds()
        setCurrentSlide(atReveal >= 0 ? atReveal : slideIndexAtPoint(
          documentForFit(document, reportedRectsRef.current),
          { x: (vp.minX + vp.maxX) / 2, y: (vp.minY + vp.maxY) / 2 },
        ))
      } else if (landedDecks.has(navKey)) {
        // Back on a deck that already landed in this page load. Its place is the
        // slide it stored when the reader left it, which is where Back returns;
        // the camera is the reader's and does not move. Not the slide under the
        // camera: Back is still animating here, across other slides.
        setCurrentSlide(resolveInitialSlide(null, readStoredSlide(deckPositionKey(document.name)), parsedSlideCount))
      } else {
        landedDecks.add(navKey)
        // An explicit ?slide link wins; otherwise resume this tab's last position
        // so a reload continues the deck instead of resetting to 1.
        const positionKey = deckPositionKey(document.name)
        // The parsed count, not the live total: this runs before the deck
        // has reported, where the two are equal, and the extent handler's
        // landing re-resolution is what corrects the aim once the deck's own
        // count arrives. Reading the live total here instead would re-run
        // this effect on that arrival and bounce the deck-nav handshake.
        const slideParam = new URLSearchParams(window.location.search).get('slide')
        const initial = resolveInitialSlide(
          slideParam,
          readStoredSlide(positionKey),
          parsedSlideCount,
        )
        landingResolvedRef.current = { total: parsedSlideCount, rects: reportedRectsRef.current !== null || !!document.deckLayout?.rects?.length }
        setCurrentSlide(initial)
        storeSlide(positionKey, initial)
        const sessionCameraAlreadyRestored =
          slideParam === null &&
          typeof window !== 'undefined' &&
          Boolean((window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt)
        const initialTarget = (writingInView || sessionCameraAlreadyRestored)
          ? null
          : navigateToSlide(editor, documentForFit(document, reportedRectsRef.current), initial, false)
        if (writingInView) {
          const writing: unknown = spatialDeckStripInView(editor)?.shape
          if (isDeckWritingShape(writing)) keepDeckPresentation(editor, writing.id, presentationShapeId)
        }
        if (initialTarget) lastNavTargetRef.current = initialTarget
      }
    }
    return () => {
      window.document.documentElement.style.removeProperty('--tlda-slide-background')
      if (deckShapeId) {
        setDeckNavActive(deckShapeId, false)
        postDeckNavActive(deckShapeId, false)
      }
    }
  }, [editor, document, parsedSlideCount, embedded, linked])

  useEffect(() => {
    if (embedded || away) return
    window.document.body.classList.add('slides-mode')
    return () => window.document.body.classList.remove('slides-mode')
  }, [embedded, away])

  const goToSlide = useCallback((index: number, animate = true, forcePreview = false) => {
    const clamped = Math.max(0, Math.min(index, totalSlides - 1))
    const boxes = forcePreview ? previewBoxes() : controlBoxes()
    if (clamped !== currentSlide && boxes[currentSlide]) {
      resetSlideFragmentsToStart(boxes[currentSlide])
    }
    setCurrentSlide(clamped)
    storeSlide(deckPositionKey(document.name), clamped)
    const page = boxes[clamped]
    const writing = page && page.shapeId !== document.pages[0]?.shapeId && document.deckLayout?.rects.length
    // Ordinary navigation runs along the HUD's pinned axis. Only a direction
    // change turns the two margin groups; stepping slides must not drag them.
    const margins = forcePreview && writingInView ? twoMarginViewBeforeSwitch() : undefined
    if (margins !== undefined) suppressFleetHudCameraTracking()
    const navTarget = writing && boxes[currentSlide]
      ? { ...editor.getCamera(), y: editor.getCamera().y + boxes[currentSlide].y - page.y }
      : navigateToSlide(editor, documentForFit(document, reportedRectsRef.current), clamped, animate && !margins)
    if (margins && navTarget && page) carryTwoMarginView(margins, page)
    if (margins === null) {
      console.warn('[SlidesNavigator] Two-margin margins not carried for slide navigation: loaded slide bounds unavailable', {
        project: document.name, slide: clamped, navigated: !!navTarget,
        camera: editor.getCamera(), observedAt: new Date().toISOString(),
      })
    }
    if (writing && navTarget) {
      editor.setCamera(navTarget, animate ? { animation: { duration: 350 } } : undefined)
      keepDeckPresentation(editor, page.shapeId, document.pages[0].shapeId)
      postSlideGoto(page.shapeId, page)
    }
    if (navTarget) lastNavTargetRef.current = navTarget
    setFragmentInfo(page ? fragmentState.get(fragmentKeyForBox(page)) ?? null : null)
    const shapeId = getDeckSyncShapeId(document)
    if (!applyingRemoteSlideRef.current && shapeId && getRole() === 'presenter') {
      broadcastSlideIndex(shapeId, clamped)
    }
  }, [editor, document, totalSlides, currentSlide, controlBoxes, previewBoxes, writingInView])

  useEffect(() => {
    const activate = (event: MessageEvent) => {
      if (event.source !== window || event.data?.type !== 'tlda-slide-activate') return
      if (event.data.projectName && event.data.projectName !== document.name) return
      if (typeof event.data.slideId === 'string' && event.data.slideId.length > 0) {
        const slides = document.slideInfo?.flatMap(info => info.slides ?? []) ?? []
        if (slides.length > 0) {
          const slide = slides.find(item => item.id === event.data.slideId)
          if (!slide) return
          // Against the deck's reported rects, for the same reason the
          // camera fits them: an address resolved on the build's prediction
          // names a position the slide may not occupy.
          const layoutIndex = (reportedRectsRef.current ?? document.deckLayout?.rects)?.findIndex(
            rect => rect.indexh === slide.indexh && rect.indexv === slide.indexv,
          ) ?? -1
          const index = layoutIndex >= 0 ? layoutIndex : slides.indexOf(slide)
          if (index >= 0) goToSlide(index)
          return
        }
      }
      if (!Number.isInteger(event.data.index)) return
      goToSlide(event.data.index)
    }
    window.addEventListener('message', activate)
    return () => window.removeEventListener('message', activate)
  }, [document.name, goToSlide])

  useEffect(() => {
    return onSlideIndex((signal) => {
      if (getRole() !== 'viewer') return
      if (signal.shapeId !== getDeckSyncShapeId(document)) return
      applyingRemoteSlideRef.current = true
      goToSlide(signal.index)
      setTimeout(() => { applyingRemoteSlideRef.current = false }, 250)
    })
  }, [document, goToSlide])

  // Jump directly to the next slide without stepping its remaining fragments.
  const handleNextSlideOnly = useCallback(() => {
    if (currentSlide < totalSlides - 1) goToSlide(currentSlide + 1)
  }, [currentSlide, totalSlides, goToSlide])

  const handlePrevSlideOnly = useCallback(() => {
    if (currentSlide > 0) goToSlide(currentSlide - 1)
  }, [currentSlide, goToSlide])

  // The previous-fragment control never changes slides. Explicit slide jumps
  // use goToSlide, which resets the slide being left before moving the host.
  const handleFragmentStep = useCallback((direction: 'next' | 'prev') => {
    const box = controlBoxes()[currentSlide]
    const counts = box && fragmentState.get(fragmentKeyForBox(box))
    if (!box || !counts || (direction === 'next' ? counts.current >= counts.total : counts.current <= 0)) return
    postFragmentStep(box.shapeId, direction, box)
  }, [currentSlide, controlBoxes])

  // Advance and keyboard forward step fragments before changing slides.
  const handleNext = useCallback(() => {
    const box = controlBoxes()[currentSlide]
    if (!box) return
    // Fragments first, but only this slide's own: another slide's unstepped
    // fragments must never hold the camera back.
    const action = nextSlideAction(fragmentState, fragmentKeyForBox(box), currentSlide, totalSlides)
    if (action === 'step-fragment') {
      postFragmentStep(box.shapeId, 'next', box)
      return
    }
    // No more fragments — go to next slide
    if (action === 'advance-slide') {
      goToSlide(currentSlide + 1)
    }
  }, [currentSlide, totalSlides, controlBoxes, goToSlide])


  const handleSelectSlide = useCallback((index: number) => {
    const clamped = Math.max(0, Math.min(index, totalSlides - 1))
    if (clamped === currentSlide) {
      const box = controlBoxes()[currentSlide]
      if (!box) return
      const key = fragmentKeyForBox(box)
      const existing = fragmentState.get(key)
      const current = existing?.current ?? fragmentInfo?.current ?? 0
      if (current <= 0) return
      const total = Math.max(existing?.total ?? 0, fragmentInfo?.total ?? 0, box.fragments?.length ?? 0)
      fragmentState.set(key, { total, current: 0 })
      pendingFragmentsRef.current.delete(key)
      if (!embedded) storeSlide(`${deckPositionKey(document.name)}:fragment:${key}`, 0)
      setFragmentInfo(total > 0 ? { current: 0, total } : null)
      postFragmentGoto(box.shapeId, box, 0)
      if (!applyingRemoteFragmentRef.current && getRole() === 'presenter') {
        broadcastSlideFragment(box.shapeId, 0, total)
      }
      return
    }
    goToSlide(clamped)
    const targetBox = controlBoxes()[clamped]
    if (targetBox) {
      const targetKey = fragmentKeyForBox(targetBox)
      const existing = fragmentState.get(targetKey)
      if (existing && existing.current > 0) {
        fragmentState.set(targetKey, { ...existing, current: 0 })
        pendingFragmentsRef.current.delete(targetKey)
        if (!embedded) storeSlide(`${deckPositionKey(document.name)}:fragment:${targetKey}`, 0)
        setFragmentInfo({ current: 0, total: existing.total })
        postFragmentGoto(targetBox.shapeId, targetBox, 0)
        if (!applyingRemoteFragmentRef.current && getRole() === 'presenter') {
          broadcastSlideFragment(targetBox.shapeId, 0, existing.total)
        }
      }
    }
  }, [totalSlides, currentSlide, controlBoxes, fragmentInfo, embedded, document.name, goToSlide])

  const handleSelectFragment = useCallback((slideIndex: number, step: number) => {
    const clamped = Math.max(0, Math.min(slideIndex, totalSlides - 1))
    if (clamped !== currentSlide) {
      goToSlide(clamped)
    }
    const box = controlBoxes()[clamped]
    if (!box) return
    const key = fragmentKeyForBox(box)
    const existing = fragmentState.get(key)
    const total = Math.max(existing?.total ?? 0, box.fragments?.length ?? 0, step)
    const targetStep = Math.max(0, Math.min(step, total))
    fragmentState.set(key, { total, current: targetStep })
    pendingFragmentsRef.current.set(key, { current: targetStep, resume: true })
    if (!embedded) storeSlide(`${deckPositionKey(document.name)}:fragment:${key}`, targetStep)
    setFragmentInfo({ current: targetStep, total })
    postFragmentGoto(box.shapeId, box, targetStep)
    if (!applyingRemoteFragmentRef.current && getRole() === 'presenter') {
      broadcastSlideFragment(box.shapeId, targetStep, total)
    }
  }, [totalSlides, currentSlide, goToSlide, controlBoxes, embedded, document.name])

  // Keyboard Left keeps its fragment-first behavior. The left edge button
  // jumps directly to the previous slide instead. Stepping back past this
  // slide's first fragment lands on the previous slide completed, as Reveal's
  // own prev() does (Skip, chat#10867272): a published copy of the deck and
  // the canvas presenter agree on reverse.
  const handlePrev = useCallback(() => {
    const box = controlBoxes()[currentSlide]
    if (!box) return
    // Try going back a fragment first — this slide's own only
    const action = prevSlideAction(fragmentState, fragmentKeyForBox(box), currentSlide)
    if (action === 'step-fragment') {
      postFragmentStep(box.shapeId, 'prev', box)
      return
    }
    // No more fragments back — go to the previous slide, shown completed
    if (action === 'retreat-slide') {
      const target = controlBoxes()[currentSlide - 1]
      const steps = target ? retreatStep(fragmentState, fragmentKeyForBox(target), target.fragments?.length ?? 0) : 0
      if (steps > 0) handleSelectFragment(currentSlide - 1, steps)
      else goToSlide(currentSlide - 1)
    }
  }, [currentSlide, controlBoxes, goToSlide, handleSelectFragment])

  // The pen wheel's steps: next/prev advance like Advance and Back; slide steps jump.
  useEffect(() => {
    const step = (event: Event) => {
      const detail = (event as CustomEvent<{ shapeId: string; step: DeckStep }>).detail
      if (detail?.shapeId !== document.pages[0]?.shapeId) return
      if (detail.step === 'slide-next') handleNextSlideOnly()
      else if (detail.step === 'slide-prev') handlePrevSlideOnly()
      else if (detail.step === 'next') handleNext()
      else if (detail.step === 'prev') handlePrev()
    }
    window.addEventListener(DECK_STEP_EVENT, step)
    return () => window.removeEventListener(DECK_STEP_EVENT, step)
  }, [document, handleNextSlideOnly, handlePrevSlideOnly, handleNext, handlePrev])

  // Keyboard navigation, on this window and inside the deck frame the
  // fragment commands go to (useDeckKeys). That frame changes with the slide
  // and the arrangement, and its document with each load (`deckLoads`).
  useDeckKeys({
    advance: handleNext,
    retreat: handlePrev,
    // A deck's address is 2D: horizontals across, verticals down under
    // their own column. Left/right walks the deck in reading order; up/down
    // moves within the column, which is the axis his 21-deep section needs.
    column: step => {
      const boxes = controlBoxes()
      const here = boxes[currentSlide]
      if (!here || here.indexh === undefined) return false
      const target = boxes.findIndex(
        b => b.indexh === here.indexh && b.indexv === (here.indexv ?? 0) + step,
      )
      if (target >= 0) goToSlide(target)
      return true
    },
    // A step cue goes to its own place -- its slide at its fragment step --
    // the same jump the navigator's fragment list makes, not one step on.
    cue: (at, step) => {
      const index = controlBoxes().findIndex(b => b.indexh === at.indexh && (b.indexv ?? 0) === (at.indexv ?? 0))
      if (index < 0) handleNext()
      else handleSelectFragment(index, step)
    },
  }, () => (away ? null : controlBoxes()[currentSlide]?.shapeId ?? ''), `${document.name} ${currentSlide} ${deckLoads} ${writingInView} ${away}`)

  const twoMarginViewBeforeSwitch = () => {
    if (!editor.getCurrentPageShapes().some(shape => isMyFleetShape(shape) && isTwoMarginLayoutShape(shape))) return undefined
    const bounds = getFleetLayoutDocumentBounds(editor, 'both-margins')
    if (!bounds) {
      console.warn('[SlidesNavigator] Two-margin view switch refused: loaded slide bounds unavailable; camera and layout unchanged', {
        project: document.name, viewedShape: spatialDeckStripInView(editor)?.shape.id,
        camera: editor.getCamera(), observedAt: new Date().toISOString(),
      })
      return null
    }
    // The HUD's camera places the panels on screen; with the panels panned away
    // from their default it is the only way to tell which margin each is in.
    let hud: { x: number; y: number; z: number } | null = null
    try { hud = editor.getViewport(FLEET_HUD_VIEWPORT_ID as TLViewportId).camera } catch { hud = null }
    return { bounds, camera: editor.getCamera(), hud, vertical: writingInView, slide: controlBoxes()[currentSlide] }
  }

  const carryTwoMarginView = (
    from: ReturnType<typeof twoMarginViewBeforeSwitch>,
    target: { x: number; y: number; width: number; height: number },
  ) => {
    if (!from?.hud) return
    const camera = editor.getCamera()
    const oldSlide = from.slide
    if (!oldSlide) return
    const source = {
      x: (oldSlide.x + from.camera.x) * from.camera.z,
      y: (oldSlide.y + from.camera.y) * from.camera.z,
      w: oldSlide.width * from.camera.z, h: oldSlide.height * from.camera.z,
    }
    const next = {
      x: (target.x + camera.x) * camera.z, y: (target.y + camera.y) * camera.z,
      w: target.width * camera.z, h: target.height * camera.z,
    }
    const hud = from.hud
    const panels = editor.getCurrentPageShapes().flatMap(shape => {
      if (!isMyFleetShape(shape) || !isTwoMarginLayoutShape(shape)) return []
      const bounds = editor.getShapePageBounds(shape.id)
      if (!bounds) return []
      const farMargin = String(shape.type) === 'fleet-source-editor' || String(shape.type) === 'fleet-deck-library'
      return [{ shape, id: shape.id, sourceEditor: farMargin,
        x: (bounds.x + hud.x) * hud.z, y: (bounds.y + hud.y) * hud.z,
        w: bounds.w * hud.z, h: bounds.h * hud.z,
      }]
    })
    const turned = new Map(turnFleetPanels(panels, source, next, from.vertical ? 'y' : 'x')
      .map(panel => [panel.id, panel]))
    const moves = panels.map(({ shape }) => {
      const point = turned.get(shape.id)!
      const offset = shape.meta.fleetLayoutOffset as { x: number; y: number } | undefined
      return { id: shape.id, type: shape.type,
        x: target.x + (offset?.x ?? 0) + point.x - next.x,
        y: target.y + (offset?.y ?? 0) + point.y - next.y,
      }
    })
    editor.run(() => editor.updateShapes(moves), { history: 'ignore' })
    dispatchFleetHudReset()
  }

  const showWriting = () => {
    const margins = twoMarginViewBeforeSwitch()
    if (margins === null) return
    const previewBox = previewBoxes()[currentSlide]
    const fragment = previewBox && fragmentState.get(fragmentKeyForBox(previewBox))
    pendingWritingFragmentRef.current = { index: currentSlide, current: fragment?.current || 0 }
    const shape = reconcileDeckWritingShape(editor, document, true)
    const layout = writingLayoutForDocument(document)
    const first = writingRectsRef.current?.[currentSlide] || layout?.rects[currentSlide]
    if (!shape || !first) return
    const target = slideIframe(shape.id)?.contentWindow
    if (target && writingRectsRef.current) {
      target.postMessage({ type: 'tlda-slide-goto', indexh: first.indexh, indexv: first.indexv }, '*')
      target.postMessage({ type: 'tlda-fragment-goto', indexh: first.indexh, indexv: first.indexv, current: fragment?.current || 0 }, '*')
      pendingWritingFragmentRef.current = null
    }
    const vp = editor.getViewportScreenBounds()
    // Include the blank writing space and leave a usable side margin. The
    // ordinary preview's slide fit remains unchanged.
    const z = fitZoomForBox(vp, { width: first.width * 1.6, height: first.height * 2 }, DECK_FRAME_OUTSET)
    if (margins) suppressFleetHudCameraTracking()
    editor.setCamera({
      x: -shape.x - first.x + (vp.width / z - first.width) / 2,
      y: -shape.y - first.y + DECK_FRAME_OUTSET,
      z,
    }, margins ? undefined : { animation: { duration: 350 } })
    carryTwoMarginView(margins, { x: shape.x + first.x, y: shape.y + first.y, width: first.width, height: first.height })
    keepDeckPresentation(editor, shape.id, presentationShapeId)
  }

  const showPreview = () => {
    const margins = twoMarginViewBeforeSwitch()
    if (margins === null) return
    const writing = spatialDeckStripInView(editor)?.shape
    const previewBox = previewBoxes()[currentSlide]
    const fragment = writing && previewBox && fragmentState.get(fragmentKeyForBox({ ...previewBox, shapeId: writing.id }))
    // goToSlide carries the margins to the preview slide.
    goToSlide(currentSlide, true, true)
    if (previewBox && fragment) postFragmentGoto(previewBox.shapeId, previewBox, fragment.current)
  }

  const boxes = controlBoxes()
  const parsedSlides = document.slideInfo?.flatMap(info => info.slides ?? []) ?? []
  const outlineSlides = buildDeckOutlineSlides(
    totalSlides,
    Array.from({ length: totalSlides }, (_, i) => {
      const box = boxes[i]
      const parsed = (box?.indexh !== undefined
        ? parsedSlides.find(s => s.indexh === box.indexh && (s.indexv ?? 0) === (box.indexv ?? 0))
        : undefined) ?? parsedSlides[i]
      return {
        index: i,
        indexh: box?.indexh ?? parsed?.indexh,
        indexv: box?.indexv ?? parsed?.indexv,
        title: (typeof box?.title === 'string' && box.title.trim()) ? box.title : parsed?.title,
        isSection: typeof box?.isSection === 'boolean' ? box.isSection : Boolean(parsed?.isSection),
        fragments: box?.fragments ?? parsed?.fragments,
        fragmentSteps: parsed?.fragmentSteps,
      }
    }),
    i => {
      const b = boxes[i]
      const fs = b ? fragmentState.get(fragmentKeyForBox(b)) : undefined
      return Math.max(fs?.total ?? 0, i === currentSlide ? (fragmentInfo?.total ?? 0) : 0)
    },
  )
  const activeBox = boxes[currentSlide]
  const effectiveFragment = fragmentInfo
    ?? (activeBox?.fragments?.length ? { current: 0, total: activeBox.fragments.length } : null)
  const lintAllowed = !embedded
    && PAGES_FROM !== 'files'
    && typeof window !== 'undefined'
    && lintFlagsSurfaceAllowed({
      search: window.location.search,
      classroom: false,
      exporting: isLinearizeRequested(),
    })
  const slideLintIndicators = useSlideLintIndicators({
    editor,
    project: document.name,
    slides: outlineSlides,
    enabled: lintAllowed,
  })

  const ghost = useSyncExternalStore(penWheelClicker.subscribe, penWheelClicker.get)
  const nav = (
    <div
      style={{ ...deckNavContainerStyle, zIndex: 'var(--tlda-z-managed-surface, 9000)' as unknown as number }}
      className={`slides-navigator${writingInView ? ' slides-navigator--writing' : ''}`}
    >
      <DeckRConsole key={deckIdentity} editor={editor} boxes={boxes} />
      <DeckWorkflowControls
        document={document}
        currentSlide={currentSlide}
        deckLoads={deckLoads}
        arrangementControl={!embedded && document.deckLayout?.rects.length ? (
        <button
          className="bookLayersBadge slides-arrangement-button"
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          onClick={() => writingInView ? showPreview() : showWriting()}
          disabled={!writingInView && editor.getIsReadonly()}
          aria-label={writingInView ? 'Arrange slides horizontally' : 'Arrange slides vertically'}
        >
          {writingInView ? 'Horizontal' : 'Vertical'}
        </button>
      ) : null} />
      {/* Using the ordinary clicker evaporates the pen wheel's ghost set. */}
      <DeckNavControls
        currentSlide={currentSlide}
        totalSlides={totalSlides}
        fragment={effectiveFragment}
        slides={outlineSlides}
        slideLintIndicators={lintAllowed ? slideLintIndicators : undefined}
        onPrevSlide={() => { penWheelClicker.set(null); handlePrevSlideOnly() }}
        onNextSlide={() => { penWheelClicker.set(null); handleNextSlideOnly() }}
        onAdvance={() => { penWheelClicker.set(null); handleNext() }}
        onPrevFragment={() => { penWheelClicker.set(null); handleFragmentStep('prev') }}
        onSelectSlide={index => { penWheelClicker.set(null); handleSelectSlide(index) }}
        onSelectFragment={(index, step) => { penWheelClicker.set(null); handleSelectFragment(index, step) }}
        counterNote={rectSourceMismatch && reportedRectsRef.current && (
          <span
            className="slides-nav-counter-mismatch"
            role="status"
            title={`This deck reports ${rectSourceMismatch.reported} slides; the build's slide list has ${rectSourceMismatch.parsed}. Slide positions come from the deck. The browser console carries both counts.`}
          >
            ⚠ {rectSourceMismatch.reported} ≠ {rectSourceMismatch.parsed}
          </span>
        )}
      />
      {ghost && ghost.shapeId === document.pages[0]?.shapeId && (
        <GhostDeckClicker
          x={ghost.x}
          y={ghost.y}
          anchor={GHOST_ANCHOR[ghost.step]}
          currentSlide={currentSlide}
          totalSlides={totalSlides}
          fragment={fragmentInfo}
          onPrevSlide={handlePrevSlideOnly}
          onNextSlide={handleNextSlideOnly}
          onAdvance={handleNext}
          onPrevFragment={() => handleFragmentStep('prev')}
        />
      )}
    </div>
  )

  // Rendered directly: this mounts inside tldraw's InFrontOfTheCanvas chrome
  // (SlideNavSlot), where the layering and event handling are correct. A
  // document.body portal does not work in tldraw — Skip's repair.
  return (
    <>
      {away ? null : nav}
      <style>{`
        .slides-arrangement-button {
          pointer-events: auto;
        }
        /* Beside the counter that is already there, not a panel of its own:
           it says the deck and the build disagree about the slide list, in
           the one place the slide count is already shown. */
        .slides-nav-counter-mismatch {
          font-size: 11px;
          margin-left: 6px;
          padding: 0 4px;
          border-radius: 3px;
          color: #8a4b00;
          background: rgba(255, 176, 32, 0.22);
          pointer-events: auto;
        }
        .tl-theme__dark .slides-nav-counter-mismatch {
          color: #ffca69 !important;
          background: rgba(255, 176, 32, 0.18);
        }
        body.slides-mode .tl-background,
        body.slides-mode .tl-container {
          background: var(--tlda-slide-background, transparent) !important;
        }
      `}</style>
    </>
  )
}
