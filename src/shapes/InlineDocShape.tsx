import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  stopEventPropagation,
  useEditor,
  useValue,
} from 'tldraw'
import type { Editor, TLShapeId } from 'tldraw'
import { useEffect, useState } from 'react'
import { appendToken } from '../authToken'
import { CanvasClipPanel } from '../CanvasClipPanel'
import { htmlSourceLineCanvasPosition } from '../htmlSourceAnchors'
import {
  findSpatialSourceShape,
  placeSpatialDocument,
  spatialDocumentIdentity,
  spatialDocumentShapeId,
} from '../spatialDocumentWorld'
import { sendCanvasPageShapesToBack } from './document-pages'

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
  }

  getDefaultProps() {
    return { w: 800, h: 1000, url: '', title: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override hideRotateHandle = () => true
  override canBind = () => false

  component(shape: any) {
    return <InlineDocComponent shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} rx={2} ry={2} />
  }
}

function InlineDocComponent({ shape }: { shape: any }) {
  if (isRenderedPageUrl(shape.props.url)) return <DocCard shape={shape} />
  return <InlineDocFrame shape={shape} />
}

/** A rendered page the server serves, of any project, at any version. */
function isRenderedPageUrl(url: unknown) {
  return typeof url === 'string' && url.startsWith('/docs/')
}

/**
 * Where `line` lands on a rendered page, or the nearest line near it that the
 * render marks: a fence like `::: {#exr-…}` carries no marker of its own, and
 * the block it opens is where the reader means. Null while the page has not
 * drawn the place yet.
 */
function nearestMarkedLine(page: any, bounds: any, line: number, file?: string) {
  for (let d = 0; d <= 30; d++) {
    for (const candidate of d === 0 ? [line] : [line + d, line - d]) {
      if (candidate < 1) continue
      const at = htmlSourceLineCanvasPosition(page, bounds, candidate, file)
      if (at === null) return null
      if ('canvasY' in at) return { line: candidate, canvasY: at.canvasY }
    }
  }
  return null
}

// A card's view never draws cards: a card sitting where its own view looks
// would draw itself inside itself without end, which crashed the tab.
const notACard = (candidate: { type: string }) => candidate.type !== 'inline-doc'

const PAGE_W = 800
const PAGE_H = 1200
// The card's rim. Content inside it belongs to the card (scroll, draw); the
// rim is where the card itself is picked up, moved and resized.
const RIM = 6

/**
 * The page the card looks at, placed on this canvas out of the way, the way a
 * markdown chip's document is. One page per URL, however many cards show it.
 */
function useParkedPage(editor: Editor, url: string, title: string, file: string): TLShapeId {
  const identity = spatialDocumentIdentity('', url, {})
  const id = spatialDocumentShapeId(identity)
  useEffect(() => {
    if (editor.getShape(id)) return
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
  }, [editor, id, identity, url, title, file])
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
        editor.updateShape({
          id: shape.id,
          type: shape.type,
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

  return (
    <HTMLContainer style={{ pointerEvents: 'all' }}>
      <div className="doc-card" title={title} style={{ width: w, height: h, padding: RIM, boxSizing: 'border-box' }}>
        <div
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
          />
        </div>
      </div>
    </HTMLContainer>
  )
}

function InlineDocFrame({ shape }: { shape: any }) {
  const { w, h, url, title } = shape.props
  const hasTitle = !!title
  const titleBarHeight = hasTitle ? 20 : 0
  const iframeH = h - titleBarHeight

  const srcUrl = url ? appendToken(url) : ''

  return (
    <HTMLContainer>
      <div
        style={{ width: w, height: h, position: 'relative', overflow: 'hidden' }}
        onPointerDown={stopEventPropagation}
        onPointerMove={stopEventPropagation}
        onPointerUp={stopEventPropagation}
      >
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
        {srcUrl ? (
          <iframe
            src={srcUrl}
            style={{
              width: '100%',
              height: iframeH,
              border: 'none',
              display: 'block',
              pointerEvents: 'all',
            }}
            sandbox="allow-scripts allow-same-origin allow-forms allow-pointer-lock"
          />
        ) : (
          <div style={{
            width: '100%',
            height: iframeH,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'rgba(0,0,0,0.2)',
            fontSize: 14,
          }} />
        )}
      </div>
    </HTMLContainer>
  )
}
