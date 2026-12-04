import {
  BaseBoxShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
  createShapeId,
  stopEventPropagation,
  useEditor,
  useValue,
} from 'tldraw'
import type { Editor, TLShapeId } from 'tldraw'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { appendToken } from '../authToken'
import { DocumentDownloadButton } from './DocumentDownloadButton'
import { CanvasClipPanel } from '../CanvasClipPanel'
import { isDocumentClipContentShape } from '../canvas-clip-shape-predicate'
import { nearestMarkedLine } from '../htmlSourceAnchors'
import {
  findSpatialSourceShape,
  placeSpatialDocument,
  spatialDocumentIdentity,
  spatialDocumentShapeId,
} from '../spatialDocumentWorld'
import { sendCanvasPageShapesToBack } from './document-pages'
import { clientPointToPage } from '../wm/viewport-coordinates'
import { isAssetDocPath, parseDocPlace } from '../../shared/doc-place.mjs'
import { resolveSlideFrame } from '../slideFramePlace'
import { log } from '../logger'
import { SlideIframePreview } from '../overlays/SlideIframePreview'
import { pinnedSourceUrl, type PaperLink } from '../leanReading'
import { besideOpenCards, cardId } from '../classroom/paperLeanCard'
import { LEAN_WIDTH } from '../classroom/paperLeanSource'
import { SharedFileBody } from './SharedFileBody'
import { documentSourceFile } from './document-download.mjs'
import type { AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'

export class InlineDocShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'inline-doc' as const
  static override props = {
    w: T.number,
    h: T.number,
    url: T.string,
    title: T.string,
    // Where to open a rendered page: a source line, and the file it is in.
    line: T.optional(T.number),
    file: T.optional(T.string),
    // Folded to a dot in place, like a sticky note; a tap opens it again.
    collapsed: T.optional(T.boolean),
    // Locked source-to-slide edge: protected from agent deletion/retargeting.
    locked: T.optional(T.boolean),
  }

  getDefaultProps() {
    return { w: 800, h: 1000, url: '', title: '' }
  }

  override canEdit = () => false
  override canResize = (shape: any) => !shape.props.collapsed
  override hideRotateHandle = () => true
  override canBind = () => false
  override hideResizeHandles = (shape: any) => !!shape.props.collapsed
  override hideSelectionBoundsBg = (shape: any) => !!shape.props.collapsed
  override hideSelectionBoundsFg = (shape: any) => !!shape.props.collapsed

  override getGeometry(shape: any) {
    if (shape.props.collapsed) return new Rectangle2d({ width: DOT, height: DOT, isFilled: true })
    return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: true })
  }

  component(shape: any) {
    return <InlineDocComponent shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    if (shape.props.collapsed) path.arc(DOT / 2, DOT / 2, DOT / 2, 0, Math.PI * 2)
    else path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    if (shape.props.collapsed) return <circle cx={DOT / 2} cy={DOT / 2} r={DOT / 2} />
    return <rect width={shape.props.w} height={shape.props.h} rx={2} ry={2} />
  }
}

const DOT = 10
const CARD_COLOR = '#9370db'

function setCollapsed(editor: Editor, shape: any, collapsed: boolean) {
  editor.updateShape({ id: shape.id, type: shape.type, props: { collapsed } } as Parameters<Editor['updateShape']>[0])
}

function setLocked(editor: Editor, shape: any, locked: boolean) {
  editor.updateShape({ id: shape.id, type: shape.type, props: { locked } } as Parameters<Editor['updateShape']>[0])
}

/**
 * A folded card: a dot where the card was. Hover names it; a tap (not a drag,
 * which moves it) opens it, as a sticky note's dot does.
 */
function CardDot({ shape }: { shape: any }) {
  const editor = useEditor()
  return (
    <HTMLContainer style={{ overflow: 'visible', pointerEvents: 'none' }}>
      <div
        className="doc-card-dot"
        title={shape.props.title}
        // The release is read on the window: the canvas captures the pointer on
        // the press (so a drag moves the dot), and the dot never sees the up.
        onPointerDown={(e) => {
          const start = { x: e.clientX, y: e.clientY }
          const up = (ev: PointerEvent) => {
            window.removeEventListener('pointerup', up, true)
            if (Math.abs(ev.clientX - start.x) > 8 || Math.abs(ev.clientY - start.y) > 8) return
            setCollapsed(editor, shape, false)
          }
          window.addEventListener('pointerup', up, true)
        }}
        style={{
          width: DOT, height: DOT, borderRadius: '50%', pointerEvents: 'auto', cursor: 'pointer',
          backgroundColor: CARD_COLOR, boxShadow: `0 0 0 2px ${CARD_COLOR}33`,
        }}
      />
    </HTMLContainer>
  )
}

const CARD_W = 520
const CARD_H = 420

/**
 * Put a card on the canvas at `pagePoint`: what a chip's hover viewer shows,
 * set down where it was dropped. Every drop of a reference that has a viewer
 * comes here (Skip, 2026-10-11: "anything that has a hover that is a viewer, I
 * should be able to drag onto the canvas").
 */
export function createDocCard(
  editor: Editor,
  pagePoint: { x: number; y: number },
  card: { url: string; title: string; line?: number; file?: string; reading?: PaperLink },
  shape: { id?: TLShapeId; w?: number } = {},
) {
  const id = shape.id ?? createShapeId()
  editor.createShape({
    id,
    type: 'inline-doc',
    x: pagePoint.x,
    y: pagePoint.y,
    opacity: 1,
    props: {
      w: shape.w ?? CARD_W,
      h: CARD_H,
      url: card.url,
      title: card.title,
      ...(card.line ? { line: card.line } : {}),
      ...(card.file ? { file: card.file } : {}),
    },
    meta: { createdAt: Date.now(), ...(card.reading && { leanReading: card.reading }) },
  } as unknown as Parameters<Editor['createShape']>[0])
  return id
}

/**
 * Both paper activations create the ordinary dismissible, version-pinned card.
 * A citation has one card, as in the published reader: opening it again
 * returns the card already open.
 */
export function createReadingCard(editor: Editor, link: PaperLink, paperOffsetY: number) {
  const bounds = editor.getShapePageBounds(link.shapeId as TLShapeId)
  if (!bounds) throw new Error('The originating paper page is unavailable.')
  const id = cardId({ page: `${link.shapeId}@${link.revision}`, path: link.entry.path, line: link.entry.startLine, endLine: link.entry.endLine, label: link.entry.label })
  if (editor.getShape(id)) return id
  const right = editor.getCurrentPageShapes().filter(s => String(s.type) === 'svg-page')
    .reduce((max, s) => Math.max(max, editor.getShapePageBounds(s)?.maxX ?? max), bounds.maxX)
  // The cited file at its own width, beside a scrollbar.
  const size = { w: LEAN_WIDTH + 16, h: CARD_H }
  const top = bounds.y + paperOffsetY
  const open = editor.getCurrentPageShapes().filter(s => String(s.type) === 'inline-doc' && (s.meta as { leanReading?: unknown })?.leanReading)
    .map(s => editor.getShapePageBounds(s.id)).filter((b): b is NonNullable<typeof b> => !!b)
  return createDocCard(editor, { x: besideOpenCards(right + 16, top, size, open), y: top }, { url: pinnedSourceUrl(link),
    title: [link.entry.path.split('/').at(-1), link.entry.part || link.entry.label, link.revision.slice(0, 7)].join(' · '),
    line: link.entry.startLine, reading: link }, { id, w: size.w })
}

/**
 * A place reference, `/docs/<project>/<file>.html#L420`, as the card it opens.
 * A search hit in an included file adds the file: `#L12@shared/code.qmd`.
 */
export function docPlaceCard(ref: string, title: string) {
  const [url, fragment = ''] = ref.split('#')
  if (!isRenderedPageUrl(url)) return null
  if (parseDocPlace(ref)?.place?.kind === 'slide') return { url: ref, title }
  const m = fragment.match(/^L(\d+)(?:@(.+))?$/)
  const line = Number(m?.[1]) || undefined
  const file = m?.[2] || undefined
  return { url, title, ...(line ? { line } : {}), ...(file ? { file } : {}) }
}

/** A card just right of `beside` (a chat row, a search panel), level with `at`. */
export function createDocCardBeside(editor: Editor, beside: DOMRect, at: DOMRect, card: { url: string; title: string; line?: number; file?: string }) {
  return createDocCard(editor, clientPointToPage(editor, { x: beside.right + 16, y: at.top }), card)
}

function InlineDocComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  // A deck on this canvas is one strip of slides side by side (53535 x 1046
  // for a 28-slide deck). Fitting that strip's width into a card left a view
  // 10px tall, and the card read as empty. A deck's card shows a slide, the
  // way the link's hover does.
  const here = useValue('inline-doc-page-here', () => {
    const id = pageAlreadyHere(editor, shape.props.url)
    if (!id) return 'absent' as const
    return String((editor.getShape(id)?.props as { url?: string } | undefined)?.url || '').includes('_tldaDeck=1') ? 'deck' as const : 'page' as const
  }, [editor, shape.props.url])
  // A page not on this canvas says itself whether it is a deck: the fetch the
  // slide preview already makes.
  const [served, setServed] = useState<{ url: string; deck: boolean } | null>(null)
  const route = cardRoute({
    slidePlace: parseDocPlace(shape.props.url)?.place?.kind === 'slide',
    renderedPage: isRenderedPageUrl(shape.props.url),
    here,
    servedDeck: served && served.url === shape.props.url ? served.deck : null,
  })
  useEffect(() => {
    if (route !== 'resolve') return
    let cancelled = false
    const url = shape.props.url
    void servedAsDeck(url, resolveSlideFrame)
      .then(deck => { if (!cancelled) setServed({ url, deck }) })
    return () => { cancelled = true }
  }, [route, shape.props.url])
  if (shape.props.collapsed) return <CardDot shape={shape} />
  if (route === 'deck') return <InlineDocFrame shape={shape} deck />
  if (route === 'page') return <DocCard shape={shape} />
  if (route === 'resolve') return <InlineDocFrame shape={shape} resolving />
  return <InlineDocFrame shape={shape} />
}

/**
 * Whether a page not on this canvas is a deck, asked of the page itself. A page
 * that cannot answer opens as a page, as it did before decks were asked, and
 * says why in the log; the card never waits on an answer that is not coming.
 */
async function servedAsDeck(url: string, resolve: typeof resolveSlideFrame): Promise<boolean> {
  try {
    return (await resolve(url, { kind: 'slide', slideId: '' })).deck
  } catch (error) {
    log.warn('doc-card', 'could not tell whether the page is a deck; opening it as a page', {
      url, error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/**
 * How a card shows its document: a slide link or a deck as a slide, a page as
 * a clip of that page, anything else in a frame. A page not on this canvas is
 * resolved first; until then nothing says whether it is a deck.
 */
function cardRoute({ slidePlace, renderedPage, here, servedDeck }: {
  slidePlace: boolean
  renderedPage: boolean
  here: 'absent' | 'deck' | 'page'
  servedDeck: boolean | null
}): 'slide' | 'deck' | 'page' | 'resolve' | 'frame' {
  if (slidePlace) return 'slide'
  if (!renderedPage) return 'frame'
  if (here === 'deck') return 'deck'
  if (here === 'page') return 'page'
  if (servedDeck == null) return 'resolve'
  return servedDeck ? 'deck' : 'page'
}

/** A rendered page the server serves, of any project, at any version. */
function isRenderedPageUrl(url: unknown) {
  if (typeof url !== 'string' || !url) return false
  // A page's own URL is often absolute (the document's html-page carries the
  // server origin); same-site is what matters, not how it is spelled.
  try {
    const parsed = new URL(url, window.location.origin)
    if (parsed.origin !== window.location.origin || !parsed.pathname.startsWith('/docs/')) return false
    return !isAssetDocPath(parsed.pathname.slice('/docs/'.length))
  } catch {
    return false
  }
}

// A card's view draws only document pages and annotations: a card sitting
// where its own view looks would draw itself inside itself without end, and
// fleet/mini-chat shapes mounted in the clip viewport would re-run their
// network fetches.
const notACard = isDocumentClipContentShape

const PAGE_W = 800
const PAGE_H = 1200
// The card's rim. Content inside it belongs to the card (scroll, draw); the
// rim is where the card itself is picked up, moved and resized.
const RIM = 6

/**
 * The page the card looks at, placed on this canvas out of the way, the way a
 * markdown chip's document is. One page per URL, however many cards show it.
 */
const documentPath = (url: string) => {
  try { return new URL(url, window.location.origin).pathname } catch { return String(url || '').split(/[?#]/)[0] }
}

/** A page of this document already on the canvas (the one being read). */
function pageAlreadyHere(editor: Editor, url: string): TLShapeId | null {
  const wanted = documentPath(url)
  const found = editor.getCurrentPageShapes().find(s =>
    (s.type as string) === 'html-page' && documentPath(String((s.props as any)?.url || '')) === wanted)
  return found ? found.id : null
}

function useParkedPage(editor: Editor, url: string, title: string, file: string): TLShapeId {
  const identity = spatialDocumentIdentity('', url, {})
  const parkedId = spatialDocumentShapeId(identity)
  // A card onto the document already open (a dragged annotation chip) looks at
  // that page, not a second copy of it.
  const here = useValue('doc-card-page-here', () => pageAlreadyHere(editor, url), [editor, url])
  const id = here ?? parkedId
  useEffect(() => {
    if (here || editor.getShape(id)) return
    const point = placeSpatialDocument(editor, identity, findSpatialSourceShape(editor), { w: PAGE_W, h: PAGE_H })
    editor.run(() => {
      editor.createShape({
        id,
        type: 'html-page',
        x: point.x,
        y: point.y,
        isLocked: true,
        // Explicit: a new shape otherwise takes the editor's opacity for the
        // next shape, which left the page faded at 0.7.
        opacity: 1,
        props: { w: PAGE_W, h: PAGE_H, url, source: file },
        meta: {
          spatialWorldDocument: true,
          spatialWorldIdentity: identity,
          spatialWorldTitle: title,
          title,
          createdAt: Date.now(),
        },
      } as unknown as Parameters<Editor['createShape']>[0])
      sendCanvasPageShapesToBack(editor)
    })
  }, [editor, here, id, identity, url, title, file])
  // A line is found through the page's source file. A link with no `@file`
  // names none, and a page parked without one never answered: the card stayed
  // at the document's top (a markdown page rendered on demand, linked as `#L20`).
  // Ask the project which source file the page was built from, the way its
  // download does.
  const unsourced = useValue('doc-card-page-unsourced', () => {
    const page = editor.getShape(id) as { props?: { source?: string }; meta?: { spatialWorldDocument?: boolean } } | undefined
    return !!page && page.meta?.spatialWorldDocument === true && !page.props?.source
  }, [editor, id])
  useEffect(() => {
    if (!unsourced) return
    let cancelled = false
    void documentSourceFile({ url }, window.location.href, href => fetch(appendToken(String(href))))
      .then(({ file: source, version }) => {
        if (cancelled || !source || version || !editor.getShape(id)) return
        editor.run(() => editor.updateShape({ id, type: 'html-page', props: { source } } as unknown as Parameters<Editor['updateShape']>[0]), { ignoreShapeLock: true })
      })
      .catch(error => log.warn('doc-card', 'the page names no source file; its lines cannot be found', {
        url, error: error instanceof Error ? error.message : String(error),
      }))
    return () => { cancelled = true }
  }, [editor, id, unsourced, url])
  return id
}

/**
 * A card an agent placed beside a line of a rendered page arrives beside the
 * page, carrying the line: only the browser knows where a line of a rendered
 * page lands. Move it there once, the way the remap after a rebuild does
 * (y = line - 100), and the remap keeps it there afterwards.
 */
function usePlaceOnAnchor(editor: Editor, shape: any) {
  const anchor = shape.meta?.placeOnAnchor ? shape.meta?.sourceAnchor : null
  const anchorPageId = anchor?.shapeId as TLShapeId | undefined
  const anchorLine = Number(anchor?.line)
  const anchorFile = anchor?.file as string | undefined
  useEffect(() => {
    if (!anchorPageId || !Number.isFinite(anchorLine)) return
    let stopped = false
    const started = Date.now()
    const look = () => {
      if (stopped) return
      const page = editor.getShape(anchorPageId) as any
      const pageBounds = editor.getShapePageBounds(anchorPageId)
      const at = page && pageBounds ? nearestMarkedLine(page, pageBounds, anchorLine, anchorFile) : null
      if (at) {
        const current = editor.getShape(shape.id)
        if (!current) return
        const meta = current.meta as any
        const currentProps = current.props as { w?: number } | undefined
        const nextX = typeof at.slideRight === 'number' && typeof at.slideLeft === 'number'
          ? (current.x < pageBounds!.x ? at.slideLeft - (currentProps?.w || 520) - 20 : at.slideRight + 10)
          : current.x
        editor.updateShape({
          id: shape.id,
          type: shape.type,
          x: nextX,
          y: at.canvasY - 100,
          meta: { ...meta, placeOnAnchor: false, sourceAnchor: { ...meta.sourceAnchor, line: at.line } },
        } as Parameters<Editor['updateShape']>[0])
        return
      }
      if (Date.now() - started < 30_000) window.setTimeout(look, 300)
    }
    look()
    return () => { stopped = true }
  }, [editor, shape.id, shape.type, anchorPageId, anchorLine, anchorFile])
}

/**
 * Another document, or another version of this one, open beside the work: a
 * live view onto its rendered page, scrolled to a place. Scroll it, zoom it,
 * draw on it with the pen. Where it comes from shows on hover; there is no bar
 * and no buttons (find-and-cards spec, Skip 2026-10-10).
 */
function DocCard({ shape }: { shape: any }) {
  const editor = useEditor()
  const { w, h, url, title, line, file } = shape.props as { w: number; h: number; url: string; title: string; line?: number; file?: string }
  const pageId = useParkedPage(editor, url, title, file || '')
  const bounds = useValue('doc-card-page-bounds', () => {
    const b = editor.getShapePageBounds(pageId)
    return b ? { x: b.x, y: b.y, w: b.w, h: b.h } : null
  }, [editor, pageId])
  usePlaceOnAnchor(editor, shape)
  const innerW = Math.max(1, w - RIM * 2)
  const innerH = Math.max(1, h - RIM * 2)
  const viewportId = useMemo(() => `doc-card-${Math.random().toString(36).slice(2, 9)}`, [])
  const contentRef = useRef<HTMLDivElement>(null)
  const [viewCamera, setViewCamera] = useState<{ x: number; y: number; z: number } | null>(null)
  // The card's view is a viewport inside the canvas, so it moves with the
  // canvas and is drawn at the canvas's zoom. The viewport learns where it is
  // only on resize and knows nothing of that zoom, so a stroke drawn through
  // the card landed below and short of the pointer (measured: a circle drawn
  // round "Tip." sat ~30px low). Tell it where it really is on screen, and at
  // what scale, whenever the canvas or the card moves.
  const mainCamera = useValue('doc-card-main-camera', () => editor.getCamera(), [editor])
  // The viewport also re-registers itself, from its own resize observer, with
  // the stale values; watching the registration puts them back.
  const registered = useValue('doc-card-viewport', () => {
    try { return editor.getViewport(viewportId as any) } catch { return null }
  }, [editor, viewportId])
  useLayoutEffect(() => {
    const canvas = contentRef.current?.querySelector<HTMLElement>('.tl-canvas')
    if (!canvas || !viewCamera || !registered) return
    const rect = canvas.getBoundingClientRect()
    const scale = rect.width / innerW
    if (!(rect.width > 0) || !Number.isFinite(scale)) return
    const z = viewCamera.z * scale
    const sb = registered.screenBounds
    const close = (a: number, b: number) => Math.abs(a - b) < 0.01
    if (close(sb.x, rect.left) && close(sb.y, rect.top) && close(sb.w, rect.width) && close(sb.h, rect.height)
      && close(registered.camera.x, viewCamera.x) && close(registered.camera.y, viewCamera.y) && Math.abs(registered.camera.z - z) < 1e-6) return
    editor.updateViewport(viewportId as any, {
      screenBounds: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      camera: { x: viewCamera.x, y: viewCamera.y, z },
    })
  }, [editor, viewportId, registered, viewCamera, mainCamera, shape.x, shape.y, innerW, innerH])
  // Open at the line, and keep it there while the page is still laying out:
  // its figures load after its text, and each one moves the line down. Once the
  // reader scrolls or pans the card, the view is theirs.
  const [opened, setOpened] = useState<{ x: number; y: number; z: number } | null>(null)
  const [readerMoved, setReaderMoved] = useState(false)
  const pageH = useValue('doc-card-page-h', () => (editor.getShape(pageId) as any)?.props?.h ?? 0, [editor, pageId])
  useEffect(() => {
    if (!line || readerMoved || !pageH || pageH === PAGE_H) return
    let stopped = false
    let timer = 0
    const started = Date.now()
    const look = () => {
      if (stopped) return
      const page = editor.getShape(pageId) as any
      const pageBounds = editor.getShapePageBounds(pageId)
      const at = page && pageBounds ? nearestMarkedLine(page, pageBounds, line, file) : null
      if (at && pageBounds) {
        const z = innerW / pageBounds.w
        const next = { x: -pageBounds.x, y: -(at.canvasY - 48 / z), z }
        setOpened(prev => prev && Math.abs(prev.y - next.y) < 1 && prev.x === next.x && prev.z === next.z ? prev : next)
        return
      }
      if (Date.now() - started < 30_000) timer = window.setTimeout(look, 300)
    }
    // Settle first: a burst of height reports is one layout pass.
    timer = window.setTimeout(look, 400)
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [editor, pageId, pageH, line, file, innerW, readerMoved])

  const locked = Boolean(shape.props.locked)

  return (
    <HTMLContainer style={{ pointerEvents: 'all' }}>
      <div className="doc-card document-download-host" title={title} style={{ width: w, height: h, padding: RIM, boxSizing: 'border-box', position: 'relative' }}>
        <DocumentDownloadButton url={url} visibleFrame={() => {
          const frames = Array.from(contentRef.current?.querySelectorAll('iframe') ?? []).filter(frame => frame.style.visibility !== 'hidden')
          return frames.length === 1 ? frames[0] : null
        }} />
        {/* Shown on hover only: fold to a dot (top left, as a sticky note does), lock, and close. */}
        <div
          className="doc-card-ctl doc-card-fold"
          title="Fold to a dot"
          onPointerDown={(e) => { stopEventPropagation(e); setCollapsed(editor, shape, true) }}
        />
        <div
          className={`doc-card-ctl doc-card-lock${locked ? ' doc-card-lock--locked' : ''}`}
          title={locked ? 'Unlock source edge (currently protected from agent deletion/retargeting)' : 'Lock source edge against agent deletion/retargeting'}
          onPointerDown={(e) => {
            stopEventPropagation(e)
            setLocked(editor, shape, !locked)
          }}
        >
          {locked ? '🔒' : '🔓'}
        </div>
        {!locked && <CloseDocCard shapeId={shape.id} />}
        <div
          ref={contentRef}
          className="doc-card-content"
          style={{ width: innerW, height: innerH, overflow: 'hidden', touchAction: 'none' }}
          onPointerDownCapture={() => setReaderMoved(true)}
          // Presses and releases stay with the card. Moves must not be stopped:
          // tldraw draws from a pointermove listener on document.body, and it
          // already ignores a move that belongs to another viewport's press.
          // Stopping them here left a stroke drawn on the card a single dot.
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
          onWheelCapture={() => setReaderMoved(true)}
        >
          <CanvasClipPanel
            mainEditor={editor}
            bounds={bounds}
            panelWidth={innerW}
            maxHeightFraction={innerH / Math.max(1, window.innerHeight)}
            panInteraction
            interactionMode="pinned"
            unboundedPanning
            requestedShapeIds={[pageId]}
            cameraOverride={opened}
            shapePredicate={notACard}
            viewportId={viewportId}
            onCamera={setViewCamera}
          />
        </div>
      </div>
    </HTMLContainer>
  )
}

/**
 * The slide a card shows: the one its link names, the one holding its line on
 * a deck, or a deck's first. Null for a card that shows no slide.
 */
function cardSlidePlace(url: string, deck: boolean, line?: number, file?: string): AnnotationViewerSlideFrame['place'] | null {
  const place = parseDocPlace(url)?.place
  if (place?.kind === 'slide') return place
  if (!deck) return null
  return line ? { kind: 'line', line, ...(file ? { file } : {}) } : { kind: 'slide', slideId: '' }
}

function CloseDocCard({ shapeId, reading = false }: { shapeId: TLShapeId; reading?: boolean }) {
  const editor = useEditor()
  useEffect(() => {
    if (!reading) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || editor.getOnlySelectedShapeId() !== shapeId ||
        document.querySelector('.annotation-viewer') || (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"], [role="dialog"]'))) return
      event.preventDefault()
      event.stopImmediatePropagation()
      editor.deleteShapes([shapeId])
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [editor, reading, shapeId])
  return <div className="doc-card-ctl doc-card-close" title="Close"
    onPointerDown={event => {
      stopEventPropagation(event)
      editor.deleteShapes([shapeId])
    }}>×</div>
}

function InlineDocFrame({ shape, deck = false, resolving = false }: { shape: any; deck?: boolean; resolving?: boolean }) {
  const { w, h, url, title, line, file } = shape.props
  const hostRef = useRef<HTMLDivElement>(null)
  const [frame, setFrame] = useState<AnnotationViewerSlideFrame | null>(null)
  const place = useMemo(() => parseDocPlace(url), [url])
  const target = useMemo(() => cardSlidePlace(url, deck, line, file), [url, deck, line, file])
  const path = place?.url || url
  useEffect(() => {
    if (!target) return
    let cancelled = false
    void resolveSlideFrame(path, target).then(resolved => {
      if (cancelled) return
      setFrame({ mode: resolved.deck ? 'slide' : 'section', path, href: url,
        place: target, at: resolved.deck ? resolved.at : null,
        ...(resolved.deck && resolved.library ? { library: true } : {}),
        ...('problem' in resolved ? { problem: resolved.problem } : {}),
      })
    })
    return () => { cancelled = true }
  }, [target, path, url])
  const hasTitle = !!title
  const titleBarHeight = hasTitle ? 20 : 0
  const iframeH = h - titleBarHeight

  const srcUrl = url ? appendToken(url) : ''

  return (
    <HTMLContainer>
      <div
        className={shape.meta?.leanReading ? 'document-download-host doc-card' : 'document-download-host'}
        ref={hostRef}
        style={{ width: w, height: h, position: 'relative', overflow: 'hidden' }}
        onPointerDown={stopEventPropagation}
        onPointerMove={stopEventPropagation}
        onPointerUp={stopEventPropagation}
      >
        {shape.meta?.leanReading && <CloseDocCard shapeId={shape.id} reading />}
        <DocumentDownloadButton url={url} visibleFrame={() => hostRef.current?.querySelector('iframe') ?? null} />
        {hasTitle && (
          <div style={{
            height: titleBarHeight,
            lineHeight: `${titleBarHeight}px`,
            background: 'rgba(0,0,0,0.06)',
            fontSize: 11,
            padding: '0 8px',
            overflow: 'hidden',
            whiteSpace: 'nowrap',
            textOverflow: 'ellipsis',
            userSelect: 'none',
          }}>
            {title}
          </div>
        )}
        {target ? (
          frame ? <SlideIframePreview key={url} frame={frame} width={w} height={iframeH} /> : <div>Loading document place…</div>
        ) : srcUrl && !resolving ? (
          <SharedFileBody reading={shape.meta?.leanReading} url={url} src={srcUrl} width={w} height={iframeH} />
        ) : (
          <div style={{
            width: '100%',
            height: iframeH,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'rgba(0,0,0,0.2)',
            fontSize: 14,
          }}>{resolving ? 'Opening…' : null}</div>
        )}
      </div>
    </HTMLContainer>
  )
}
