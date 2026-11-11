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

import { useCallback, useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useValue, type Editor, type TLViewportId } from 'tldraw'
import { DECK_STEP_EVENT, keepDeckPresentation, postDeckNavActive, releaseDeckPresentation, setDeckNavActive, slideIframe, type DeckStep } from './deckNavHandshake'
import { isLinearizeRequested, runQueryTriggeredLinearize } from './linearizeDeckExport'
import { DECK_FRAME_OUTSET, deckLayout, documentForFit, fitZoomForBox, withMeasuredHeights, type DeckSlideRect } from './loaders/deckLayout'
import type { SvgDocument } from './svgDocumentLoader'
import { isDeckWritingShape, reconcileDeckWritingShape, writingLayoutForDocument } from './loaders/deckWriting'
import { spatialDeckStripInView } from './shapes/document-pages'
import { getFleetLayoutDocumentBounds } from './shapes/fleet-layout-context'
import { isTwoMarginLayoutShape } from './shapes/fleet-layout-plan'
import { isMyFleetShape } from './shapes/fleet-ownership'
import { turnFleetPanel } from './shapes/fleet-layout-wrap'
import { dispatchFleetHudReset } from './wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from './wm/fleet-hud-layer'
import { suppressFleetHudCameraTracking } from './wm/fleet-hud-state'
import { broadcastSlideFragment, broadcastSlideIndex, onSlideFragment, onSlideIndex } from './useYjsSync'
import { getRole } from './viewerRole'
import { DeckWorkflowControls } from './DeckWorkflow'
import { DeckRConsole } from './DeckRConsole'
import {
  deckPositionKey,
  fragmentKeyForReport,
  fragmentKeyForSlide,
  nextSlideAction,
  prevSlideAction,
  resolveInitialSlide,
} from './slidesFragmentState'

function readStoredSlide(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function storeSlide(key: string, index: number): void {
  try {
    window.sessionStorage.setItem(key, String(index))
  } catch {
    // Private mode etc: resume is a convenience, never a requirement.
  }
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
  }))
}

function navigateToSlide(editor: Editor, document: SvgDocument, index: number, animate = true): { x: number; y: number; z: number } | null {
  const page = slideBoxes(document)[index]
  if (!page) return null
  const vp = editor.getViewportScreenBounds()
  // Keep the whole slide visible and centered. Width-only fitting clips decks
  // whose authored aspect ratio is taller than the browser viewport, which
  // makes adjacent slides appear to jump between centered and cut off.
  // Fit the padded frame, not the bare authored rect: exact-fitting the rect
  // puts the slide edges — and the parent-drawn frame around them — at the
  // viewport edges with zero breathing room (measured: fresh camera y=0
  // z=0.838, title clipped at top). The slideless fallback box is the whole
  // strip with no frame in it, so it fits exactly as before.
  const pad = document.deckLayout?.rects?.length ? DECK_FRAME_OUTSET : 0
  const z = fitZoomForBox(vp, page, pad)
  const target = {
    x: -page.x + (vp.width / z - page.width) / 2,
    y: -page.y + (vp.height / z - page.height) / 2,
    z,
  }
  // Keep reveal's own address in step, so fragments and anything reading
  // getIndices() answer for the slide the camera is actually on.
  if (page.indexh !== undefined) {
    slideIframe(page.shapeId)?.contentWindow?.postMessage(
      { type: 'tlda-slide-goto', indexh: page.indexh, indexv: page.indexv ?? 0 }, '*',
    )
  }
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

/**
 * Send fragment step message to the slide's iframe.
 *
 * The address travels with the command. In a deck strip reveal derives its
 * active page from scroll position, which is structurally 0 because nothing
 * scrolls, so `getCurrentSlide()` reverts to the first slide after any layout
 * pass. A command that means "this slide's next fragment" therefore has to say
 * which slide it means; the deck cannot be relied on to still know.
 */
function stepFragment(
  shapeId: string,
  direction: 'next' | 'prev',
  at?: { indexh?: number; indexv?: number },
): boolean {
  const el = slideIframe(shapeId)
  if (!el?.contentWindow) return false
  el.contentWindow.postMessage({
    type: direction === 'next' ? 'tlda-fragment-next' : 'tlda-fragment-prev',
    indexh: at?.indexh,
    indexv: at?.indexv ?? 0,
  }, '*')
  return true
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
    sent = stepFragment(shapeId, direction, at) || sent
  }
  return sent
}

function resetSlideFragmentsToStart(box: { shapeId: string; indexh?: number; indexv?: number }): void {
  const key = fragmentKeyForBox(box)
  const fs = fragmentState.get(key)
  if (!fs || fs.current <= 0) return
  let sent = true
  for (let i = 0; i < fs.current; i++) {
    sent = stepFragment(box.shapeId, 'prev', box) && sent
  }
  if (sent) fragmentState.set(key, { ...fs, current: 0 })
}

export function SlidesNavigator({ editor, document, embedded = false }: SlidesNavigatorProps) {
  const writingInView = useValue(`deck-writing-in-view-${document.name}`, () => {
    const viewed: unknown = spatialDeckStripInView(editor)?.shape
    return isDeckWritingShape(viewed) && viewed.meta.canonicalDeckShapeId === document.pages[0]?.shapeId
  }, [editor, document])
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
        if (box.indexh !== undefined) {
          slideIframe(box.shapeId)?.contentWindow?.postMessage(
            { type: 'tlda-slide-goto', indexh: box.indexh, indexv: box.indexv ?? 0 }, '*',
          )
        }
      }, 100)
    })
    return () => { unsubscribe(); clearTimeout(timer) }
  }, [editor, document, currentSlide, previewBoxes])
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
      const freshLayout = (
        extentSlides.length > 0 &&
        typeof e.data.width === 'number' && e.data.width > 0 &&
        typeof e.data.height === 'number' && e.data.height > 0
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
      frame.contentWindow.postMessage(
        { type: 'tlda-slide-goto', indexh: box.indexh, indexv: box.indexv ?? 0 }, '*',
      )
      // This frame is newly up, so anything holding a reference to its document
      // is holding the previous one.
      setDeckLoads(n => n + 1)
      // Grow the fit rectangles when the extent carries measured heights, and
      // re-fit the current slide: the camera fitted authored rects at mount,
      // and boxes grown since would otherwise stay cut at the window edge.
      // Without animation -- a jump to the correct fit, not a new motion.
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
        // hand is the only reading that cannot be stale.
        const staleLanding = !!landing && (landing.total !== reportedTotal || !landing.rects)
        let aimIndex = inRangeSlide
        if (staleLanding) {
          const positionKey = deckPositionKey(document.name)
          aimIndex = resolveInitialSlide(
            new URLSearchParams(window.location.search).get('slide'),
            readStoredSlide(positionKey),
            reportedTotal,
          )
          landingResolvedRef.current = { total: reportedTotal, rects: true }
          setCurrentSlide(aimIndex)
          storeSlide(positionKey, aimIndex)
        }
        const heights = layout.rects.map(r => r.height)
        const prev = lastFitHeightsRef.current
        const moved = staleLanding ||
          !prev || prev.length !== heights.length ||
          heights.some((h, i) => Math.abs(h - prev[i]) > 5)
        if (moved) {
          const target = lastNavTargetRef.current
          const cam = editor.getCamera()
          const userMovedCamera = target !== null && (
            Math.abs(cam.x - target.x) > 0.5 ||
            Math.abs(cam.y - target.y) > 0.5 ||
            Math.abs(cam.z - target.z) > 1e-3
          )
          // A reloaded preview frame can announce after a Writing jump. Its
          // measured sizes must not pull that view back into the preview.
          const viewed: unknown = spatialDeckStripInView(editor)?.shape
          const viewingWriting = isDeckWritingShape(viewed) && viewed.meta.canonicalDeckShapeId === document.pages[0]?.shapeId
          if (!userMovedCamera && !viewingWriting) {
            lastFitHeightsRef.current = heights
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
  }, [document, currentSlide, editor, previewBoxes, noteRectSources])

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
        const here = boxes[currentSlide]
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
  }, [currentSlide, controlBoxes, document.name, embedded])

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
    if (!embedded) window.document.body.classList.add('slides-mode')
    // The handshake: this navigator's presence is what hides the deck's native
    // controls. Mounting claims the deck; unmounting releases it back to native.
    const deckShapeId = document.pages[0]?.shapeId ?? ''
    if (deckShapeId) {
      setDeckNavActive(deckShapeId, true)
      postDeckNavActive(deckShapeId, true)
    }
    const navKey = `${document.name} ${document.pages[0]?.shapeId ?? ''} ${parsedSlideCount}`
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
        // The reader is already on the deck — take the slide in view and move nothing.
        const vp = editor.getViewportPageBounds()
        setCurrentSlide(slideIndexAtPoint(
          documentForFit(document, reportedRectsRef.current),
          { x: (vp.minX + vp.maxX) / 2, y: (vp.minY + vp.maxY) / 2 },
        ))
      } else {
        // An explicit ?slide link wins; otherwise resume this tab's last position
        // so a reload/remount continues the deck instead of resetting to 1.
        const positionKey = deckPositionKey(document.name)
        // The parsed count, not the live total: this runs before the deck
        // has reported, where the two are equal, and the extent handler's
        // landing re-resolution is what corrects the aim once the deck's own
        // count arrives. Reading the live total here instead would re-run
        // this effect on that arrival and bounce the deck-nav handshake.
        const initial = resolveInitialSlide(
          new URLSearchParams(window.location.search).get('slide'),
          readStoredSlide(positionKey),
          parsedSlideCount,
        )
        landingResolvedRef.current = { total: parsedSlideCount, rects: reportedRectsRef.current !== null }
        setCurrentSlide(initial)
        storeSlide(positionKey, initial)
        const initialTarget = writingInView ? null : navigateToSlide(editor, documentForFit(document, reportedRectsRef.current), initial, false)
        if (writingInView) {
          const writing: unknown = spatialDeckStripInView(editor)?.shape
          if (isDeckWritingShape(writing)) keepDeckPresentation(editor, writing.id, presentationShapeId)
        }
        if (initialTarget) lastNavTargetRef.current = initialTarget
      }
    }
    return () => {
      if (!embedded) window.document.body.classList.remove('slides-mode')
      window.document.documentElement.style.removeProperty('--tlda-slide-background')
      if (deckShapeId) {
        setDeckNavActive(deckShapeId, false)
        postDeckNavActive(deckShapeId, false)
      }
    }
  }, [editor, document, parsedSlideCount, embedded])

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
      slideIframe(page.shapeId)?.contentWindow?.postMessage(
        { type: 'tlda-slide-goto', indexh: page.indexh, indexv: page.indexv ?? 0 }, '*',
      )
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
    stepFragment(box.shapeId, direction, box)
  }, [currentSlide, controlBoxes])

  useEffect(() => {
    const step = (event: Event) => {
      const detail = (event as CustomEvent<{ shapeId: string; step: DeckStep }>).detail
      if (detail?.shapeId !== document.pages[0]?.shapeId) return
      if (detail.step === 'slide-next') handleNextSlideOnly()
      else if (detail.step === 'slide-prev') handlePrevSlideOnly()
      else if (detail.step === 'fragment-next') handleFragmentStep('next')
      else if (detail.step === 'fragment-prev') handleFragmentStep('prev')
    }
    window.addEventListener(DECK_STEP_EVENT, step)
    return () => window.removeEventListener(DECK_STEP_EVENT, step)
  }, [document, handleNextSlideOnly, handlePrevSlideOnly, handleFragmentStep])

  // Advance and keyboard forward step fragments before changing slides.
  const handleNext = useCallback(() => {
    const box = controlBoxes()[currentSlide]
    if (!box) return
    // Fragments first, but only this slide's own: another slide's unstepped
    // fragments must never hold the camera back.
    const action = nextSlideAction(fragmentState, fragmentKeyForBox(box), currentSlide, totalSlides)
    if (action === 'step-fragment') {
      stepFragment(box.shapeId, 'next', box)
      return
    }
    // No more fragments — go to next slide
    if (action === 'advance-slide') {
      goToSlide(currentSlide + 1)
    }
  }, [currentSlide, totalSlides, controlBoxes, goToSlide])

  // Keyboard Left keeps its fragment-first behavior. The left edge button
  // jumps directly to the previous slide instead.
  const handlePrev = useCallback(() => {
    const box = controlBoxes()[currentSlide]
    if (!box) return
    // Try going back a fragment first — this slide's own only
    const action = prevSlideAction(fragmentState, fragmentKeyForBox(box), currentSlide)
    if (action === 'step-fragment') {
      stepFragment(box.shapeId, 'prev', box)
      return
    }
    // No more fragments back — go to prev slide
    if (action === 'retreat-slide') {
      goToSlide(currentSlide - 1)
    }
  }, [currentSlide, controlBoxes, goToSlide])

  // Keyboard navigation
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.('input, textarea, select, [contenteditable="true"], .cm-editor')) return
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault()
        handleNext()
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        handlePrev()
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // A deck's address is 2D: horizontals across, verticals down under
        // their own column. Left/right walks the deck in reading order; up/down
        // moves within the column, which is the axis his 21-deep section needs.
        const boxes = controlBoxes()
        const here = boxes[currentSlide]
        if (!here || here.indexh === undefined) return
        e.preventDefault()
        const step = e.key === 'ArrowDown' ? 1 : -1
        const target = boxes.findIndex(
          b => b.indexh === here.indexh && b.indexv === (here.indexv ?? 0) + step,
        )
        if (target >= 0) goToSlide(target)
      }
    }
    window.addEventListener('keydown', handler)
    // Also listen inside the deck, because a click on the slide focuses the
    // iframe and key events then go to its document instead of this one.
    // Measured: with ambient focus ArrowRight steps (0/7) -> (1/7); after a
    // click on the canvas, focus reads IFRAME and the same key does nothing,
    // while the buttons keep working because a click is routed by hit-testing
    // rather than focus. The deck itself runs with Reveal keyboard:false in
    // deck mode, so nothing there handles the key either -- it lands in a
    // document told to ignore it while the only handler sits in a document
    // that no longer has focus.
    //
    // The deck is same-origin, so this is the same handler on a second
    // document rather than a forwarding protocol: no new message type, and no
    // key does anything it did not already do.
    // Taken from the same box the fragment commands are sent to, so the
    // document listened to is the deck those keys would drive.
    //
    // Re-attached on every deck announcement: a reloaded frame carries a NEW
    // document, and a listener on the old one is attached to nothing. The
    // extent is emitted once per frame load, so `deckLoads` changes exactly
    // when the document this needs to hold does — no slide-change gesture
    // required to pick it up, and no polling.
    const deckDocument = slideIframe(controlBoxes()[currentSlide]?.shapeId ?? '')?.contentDocument ?? null
    deckDocument?.addEventListener('keydown', handler)
    return () => {
      window.removeEventListener('keydown', handler)
      deckDocument?.removeEventListener('keydown', handler)
    }
  }, [handleNext, handlePrev, controlBoxes, currentSlide, goToSlide, deckLoads, writingInView])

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
    const moves = editor.getCurrentPageShapes().flatMap(shape => {
      if (!isMyFleetShape(shape) || !isTwoMarginLayoutShape(shape)) return []
      const bounds = editor.getShapePageBounds(shape.id)
      if (!bounds) return []
      const point = turnFleetPanel({
        x: (bounds.x + hud.x) * hud.z, y: (bounds.y + hud.y) * hud.z,
        w: bounds.w * hud.z, h: bounds.h * hud.z,
      }, source, next, from.vertical ? 'y' : 'x')
      const offset = shape.meta.fleetLayoutOffset as { x: number; y: number } | undefined
      return [{ id: shape.id, type: shape.type,
        x: target.x + (offset?.x ?? 0) + point.x - next.x,
        y: target.y + (offset?.y ?? 0) + point.y - next.y,
      }]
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
    if (previewBox && fragment) {
      slideIframe(previewBox.shapeId)?.contentWindow?.postMessage({
        type: 'tlda-fragment-goto', indexh: previewBox.indexh, indexv: previewBox.indexv, current: fragment.current,
      }, '*')
    }
  }

  const slideCorners = useValue(`deck-depth-corners-${document.name}`, () => {
    const boxes = writingInView ? controlBoxes() : previewBoxes()
    return boxes.map((box, index) => {
      const point = editor.pageToScreen({ x: box.x + box.width, y: box.y })
      return { index, x: point.x, y: point.y }
    })
  }, [editor, document, controlBoxes, previewBoxes, writingInView, deckLoads])

  const containerStyle: React.CSSProperties = {
    position: 'fixed',
    inset: 0,
    zIndex: 'var(--tlda-z-top-control)',
    pointerEvents: 'none',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    touchAction: 'none',
    fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
    fontSize: 14,
  }

  const btnStyle: React.CSSProperties = {
    width: 48,
    height: 72,
    borderRadius: 999,
    border: 'none',
    background: 'transparent',
    boxShadow: 'none',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 20,
    color: 'var(--tl-color-text)',
    transition: 'background 0.15s, opacity 0.15s',
    WebkitTapHighlightColor: 'transparent',
    pointerEvents: 'auto',
    position: 'fixed',
    top: '50%',
    transform: 'translateY(-50%)',
    opacity: 0.14,
  }

  const disabledBtnStyle: React.CSSProperties = {
    ...btnStyle,
    opacity: 0.1,
    cursor: 'default',
  }

  const hasNextFragment = !!fragmentInfo && fragmentInfo.current < fragmentInfo.total
  const hasPrevFragment = !!fragmentInfo && fragmentInfo.current > 0
  const hasFragments = !!fragmentInfo && fragmentInfo.total > 0
  const isFirst = currentSlide === 0
  const isLastSlide = currentSlide === totalSlides - 1
  const advanceDisabled = isLastSlide && !hasNextFragment

  // Buttons stop pointer/touch propagation (the chrome convention —
  // RecognizeButton, DocumentPanel buttons): tldraw does not ignore button
  // targets, so without this an arrow tap under the pen tool would start a
  // pen mark. The container itself is pointer-events none.
  const nav = (
    <div
      style={containerStyle}
      className={`slides-navigator${writingInView ? ' slides-navigator--writing' : ''}`}
    >
      <DeckRConsole key={deckIdentity} editor={editor} box={controlBoxes()[currentSlide]} />
      <DeckWorkflowControls document={document} slideCorners={slideCorners} deckLoads={deckLoads} arrangementControl={!embedded && document.deckLayout?.rects.length ? (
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
      <button
        className="slides-nav-button slides-nav-button--prev"
        style={{ ...(isFirst ? disabledBtnStyle : btnStyle), left: 'max(72px, calc(env(safe-area-inset-left) + 72px))' }}
        onClick={handlePrevSlideOnly}
        onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation}
        onTouchStart={stopEventPropagation}
        onTouchEnd={stopEventPropagation}
        disabled={isFirst}
        aria-label="Previous slide"
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <g transform="rotate(180 12 12)">
            <polyline points="7 6 13 12 7 18" />
            <line x1="17" y1="6" x2="17" y2="18" />
          </g>
        </svg>
      </button>
      <span className="slides-nav-counter">
        {currentSlide + 1} / {totalSlides}
        {rectSourceMismatch && reportedRectsRef.current && (
          <span
            className="slides-nav-counter-mismatch"
            role="status"
            title={`This deck reports ${rectSourceMismatch.reported} slides; the build's slide list has ${rectSourceMismatch.parsed}. Slide positions come from the deck. The browser console carries both counts.`}
          >
            ⚠ {rectSourceMismatch.reported} ≠ {rectSourceMismatch.parsed}
          </span>
        )}
      </span>
      {hasPrevFragment && (
        <button
          className="slides-nav-button slides-nav-button--prev-fragment"
          style={{ ...btnStyle, right: 'max(116px, calc(env(safe-area-inset-right) + 116px))' }}
          onClick={() => handleFragmentStep('prev')}
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          aria-label="Previous fragment"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      )}
      <button
        className="slides-nav-button slides-nav-button--next"
        style={{ ...(advanceDisabled ? disabledBtnStyle : btnStyle), right: hasFragments
          ? 'max(64px, calc(env(safe-area-inset-right) + 64px))'
          : 'max(54px, calc(env(safe-area-inset-right) + 54px))' }}
        onClick={handleNext}
        onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation}
        onTouchStart={stopEventPropagation}
        onTouchEnd={stopEventPropagation}
        disabled={advanceDisabled}
        aria-label="Advance"
      >
        {hasFragments && <span className="slides-fragment-counter">{fragmentInfo.current} / {fragmentInfo.total}</span>}
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="9 6 15 12 9 18" />
        </svg>
      </button>
      {hasFragments && (
        <button
          className="slides-nav-button slides-nav-button--next-slide"
          style={{ ...(isLastSlide ? disabledBtnStyle : btnStyle), right: 'max(12px, calc(env(safe-area-inset-right) + 12px))' }}
          onClick={handleNextSlideOnly}
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          disabled={isLastSlide}
          aria-label="Next slide"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="7 6 13 12 7 18" />
            <line x1="17" y1="6" x2="17" y2="18" />
          </svg>
        </button>
      )}
    </div>
  )

  // Rendered directly: this mounts inside tldraw's InFrontOfTheCanvas chrome
  // (SlideNavSlot), where the layering and event handling are correct. A
  // document.body portal does not work in tldraw — Skip's repair.
  return (
    <>
      {nav}
      <style>{`
        .slides-arrangement-button {
          pointer-events: auto;
        }
        .slides-navigator button:active {
          background: transparent !important;
          opacity: 0.7 !important;
        }
        .slides-navigator button:hover {
          opacity: 0.6 !important;
        }
        /* Skip: "just text plz--no background. and place lower so it's under
           the voicehud---we no bg it should fit". #voice-hud is fixed at
           bottom: 20px and is 19px tall, so 3px clears it with the counter in
           the strip underneath. Same offset at every width — the voice HUD it
           sits under has one too. */
        .slides-nav-counter {
          position: fixed;
          left: 50%;
          bottom: 3px;
          transform: translateX(-50%);
          display: flex;
          align-items: center;
          justify-content: center;
          color: var(--tl-color-text);
          pointer-events: none;
          font-size: 11px;
          font-variant-numeric: tabular-nums;
          opacity: var(--ui-tone-dormant);
        }
        .slides-fragment-counter {
          position: absolute;
          right: 34px;
          white-space: nowrap;
          font-size: 10px;
          font-variant-numeric: tabular-nums;
        }
        .tl-theme__dark .slides-navigator {
          color: #e0e0e0 !important;
        }
        .tl-theme__dark .slides-navigator button {
          color: #e0e0e0 !important;
          background: transparent !important;
        }
        .tl-theme__dark .slides-navigator button:active {
          background: transparent !important;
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
        @media (max-width: 900px), (pointer: coarse) {
          .slides-nav-button {
            width: 44px !important;
            height: 84px !important;
          }
        }
        body.slides-mode .tl-background,
        body.slides-mode .tl-container {
          background: var(--tlda-slide-background, transparent) !important;
        }
      `}</style>
    </>
  )
}
