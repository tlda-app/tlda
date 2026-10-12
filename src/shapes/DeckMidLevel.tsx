import { useContext, useEffect, useRef, useState } from 'react'
import { HTMLContainer, stopEventPropagation, useEditor, useValue } from 'tldraw'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { deckLayout, deckArrangementOptions, withMeasuredHeights, type DeckSlide, type DeckSlideRect } from '../loaders/deckLayout'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { ProjectContext } from '../PanelContext'
import { fleetDurable, fleetEphemeral, getHumanId } from '../fleet/fleet-data.mjs'
import { cycleChatMark } from '../fleet/chat-marks-dom'
import './DeckMidLevel.css'

type PlanMark = { id: string; quote: string; status: 'live' | 'cut' | 'question'; human?: boolean; slide?: { deck?: string; n?: number; id?: string; afterId?: string } }
type PlanChunk = { eventId: number; mark: PlanMark }

/**
 * His marked chat about this deck (shared/chat-marks.mjs). Where each chunk
 * sits is decided against the current layout (slideIndexOf below).
 */
function useDeckPlan(deck: string | null): PlanChunk[] {
  const [plan, setPlan] = useState<PlanChunk[]>([])
  useEffect(() => {
    if (!deck) return
    let live = true
    const load = () => {
      fleetEphemeral('chat-plan', {})
        .then((r: any) => {
          if (!live || !r?.ok) return
          const next: PlanChunk[] = []
          for (const e of r.events || []) {
            for (const mark of (e.metadata?.chat_marks || []) as PlanMark[]) {
              if (mark.slide && mark.slide.deck === deck) next.push({ eventId: e.id, mark })
            }
          }
          setPlan(next)
        })
        .catch((e: any) => console.warn('[deck-plan] read failed:', e?.message || e))
    }
    load()
    window.addEventListener('tlda-chat-marks-changed', load)
    return () => { live = false; window.removeEventListener('tlda-chat-marks-changed', load) }
  }, [deck])
  return plan
}

type DeckMidLevelShape = {
  id: string
  x: number
  y: number
  props: { url?: unknown; w: number; h: number }
}

type DeckPageInfo = {
  variant?: string
  width?: number
  height?: number
  slides?: DeckSlide[]
}

/**
 * Mid-level deck: a clickable cell over every slide, in place.
 *
 * The deck's own page stays live underneath, drawn as a sketch by its bridge
 * (text as bars, figures kept; html-injector.mjs, tlda-gestalt). The cells
 * come from the build's page-info.json run through the same deckLayout the
 * loader used, so they sit exactly over the slides. Hovering one shows that
 * slide in full; clicking one zooms the canvas to it.
 */
export function DeckMidLevel({ shape }: { shape: DeckMidLevelShape }) {
  const editor = useEditor()
  const [cells, setCells] = useState<Array<{ rect: DeckSlideRect; title: string; id?: string }>>([])
  const [authoredHeight, setAuthoredHeight] = useState(0)
  const doc = useContext(ProjectContext) as any
  const deckName: string | null = doc?.projectName || doc?.name || null
  const plan = useDeckPlan(deckName)
  // Dragging a chunk to another slide. A press that moves past a few pixels is
  // a drag; one that does not is a tap, which cycles the status.
  const drag = useRef<{ el: HTMLElement; markId: string; eventId: number; x0: number; y0: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const zoom = useValue(`deck-mid-zoom-${shape.id}`, () => editor.getZoomLevel(), [editor, shape.id])
  useEffect(() => {
    const controller = new AbortController()
    let live = true
    const load = async () => {
      try {
        const pageUrl = new URL(String(shape.props.url || ''), window.location.origin)
        const dir = pageUrl.pathname.slice(0, pageUrl.pathname.lastIndexOf('/') + 1)
        const res = await fetch(`${dir}page-info.json`, { signal: controller.signal })
        if (!res.ok) return
        const infos = await res.json()
        if (!Array.isArray(infos)) return
        const deck = (infos as DeckPageInfo[]).find(info => info?.variant === 'slides' && Array.isArray(info.slides))
          ?? (infos as DeckPageInfo[]).find(info => Array.isArray(info?.slides))
        if (!deck || typeof deck.width !== 'number' || typeof deck.height !== 'number') return
        setAuthoredHeight(deck.height)
        // Mid zoom can mount after the bridge has already measured overflow.
        // Read that same document's content heights, then follow later extents.
        const pages = Array.from(htmlIframeElements.get(shape.id)?.contentDocument?.querySelectorAll('.scroll-page') || [])
        const slides = (deck.slides ?? []).map((slide, index) => ({
          ...slide,
          measuredHeight: pages[index]
            ? Math.max(0, ...Array.from(pages[index].querySelectorAll('section')).map(section => section.scrollHeight))
            : undefined,
        }))
        const layout = deckLayout(slides, {
          width: deck.width, height: deck.height, ...deckArrangementOptions(String(shape.props.url || '')),
        })
        const titles = new Map<number, string>()
        const ids = new Map<number, string>()
        for (const slide of deck.slides ?? []) {
          if (slide && typeof slide.title === 'string' && slide.title) titles.set(slide.index, slide.title)
          if (slide && typeof slide.id === 'string' && slide.id) ids.set(slide.index, slide.id)
        }
        if (!live) return
        setCells(layout.rects.map(rect => ({
          rect,
          title: titles.get(rect.index) ?? `Slide ${rect.index + 1}`,
          ...(ids.has(rect.index) ? { id: ids.get(rect.index) } : {}),
        })))
      } catch {
        // A deck with no address space keeps the blank wash below — the same
        // look as the map placeholder, never a broken sketch.
      }
    }
    void load()
    return () => { live = false; controller.abort() }
  }, [shape.id, shape.props.url])
  useEffect(() => {
    const measured = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-deck-extent' || event.data.shapeId !== shape.id) return
      setAuthoredHeight(event.data.height)
      const layout = deckLayout(withMeasuredHeights(event.data.slides || []), {
        width: event.data.width, height: event.data.height,
        ...deckArrangementOptions(String(shape.props.url || '')),
      })
      setCells(previous => previous.map(cell => ({
        ...cell, rect: layout.rects.find(rect => rect.index === cell.rect.index) || cell.rect,
      })))
    }
    window.addEventListener('message', measured)
    return () => window.removeEventListener('message', measured)
  }, [shape.id, shape.props.url])
  // Canvas-space lengths shrink with the zoom; sizing against it keeps the
  // cell hairline constant in screen px.
  const z = Math.max(zoom, SPATIAL_MAP_ZOOM)
  const hairPx = 1.2 / z
  const chunkPx = 12 / z
  // Which slide a chunk sits beside: by the slide's section id (#spread, or
  // the one he sets with {#id}), never by number. A chunk whose slide id is no
  // longer in the deck is not drawn beside anything; chat_plan lists it. A
  // "new slide after #k" chunk sits beside #k, where that slide would go.
  const slideIndexOf = (slide: NonNullable<PlanMark['slide']>): number => {
    const id = slide.afterId || slide.id
    return id ? cells.findIndex(c => c.id === id) : -1
  }
  const chunksBeside = new Map<number, PlanChunk[]>()
  for (const chunk of plan) {
    const k = slideIndexOf(chunk.mark.slide!)
    if (!(k >= 0 && k < cells.length)) continue
    if (!chunksBeside.has(k)) chunksBeside.set(k, [])
    chunksBeside.get(k)!.push(chunk)
  }
  // The gap beside each slide: to its right in a horizontal deck (up to the
  // next slide), below it in a vertical one. The last slide takes the same
  // width as the others' gaps.
  const gapBeside = (i: number) => {
    const r = cells[i].rect
    const next = cells[i + 1]?.rect
    if (deckArrangementOptions(String(shape.props.url || '')).mode === 'vertical') {
      return { x: r.x, y: r.y + r.height, w: r.width, h: next ? next.y - (r.y + r.height) : authoredHeight }
    }
    if (next && next.y > r.y + r.height) return { x: r.x, y: r.y + r.height, w: r.width, h: next.y - (r.y + r.height) }
    const w = next ? next.x - (r.x + r.width) : r.width * 0.5
    return { x: r.x + r.width, y: r.y, w, h: r.height }
  }
  // Pen and highlighter marks go to the canvas; the cells only take the
  // pointer under select and hand.
  const cellsTakePointer = useValue(`deck-mid-tool-${shape.id}`, () => {
    const tool = editor.getCurrentToolId()
    return tool === 'select' || tool === 'hand'
  }, [editor, shape.id])
  const reveal = (slide: { h: number; v: number } | null) => {
    htmlIframeElements.get(shape.id)?.contentWindow?.postMessage({ type: 'tlda-gestalt-reveal', slide }, '*')
  }
  return (
    <HTMLContainer>
      <div
        className="deck-mid-level"
        style={{ width: shape.props.w, height: shape.props.h, pointerEvents: cellsTakePointer ? undefined : 'none' }}
      >
        {cells.map(cell => (
          <button
            key={cell.rect.index}
            type="button"
            className="deck-mid-cell"
            style={{
              left: cell.rect.x,
              top: cell.rect.y,
              width: cell.rect.width,
              height: cell.rect.height,
              boxShadow: `inset 0 0 0 ${hairPx}px color-mix(in srgb, currentColor 22%, transparent)`,
            }}
            onPointerEnter={() => reveal({ h: cell.rect.indexh, v: cell.rect.indexv })}
            onPointerLeave={() => reveal(null)}
            onPointerDown={(event) => stopEventPropagation(event)}
            onClick={() => {
              editor.zoomToBounds({
                x: shape.x + cell.rect.x,
                y: shape.y + cell.rect.y,
                w: cell.rect.width,
                h: cell.rect.height,
              }, { animation: { duration: 300 } })
            }}
            aria-label={cell.title}
          />
        ))}
        {cells.map((cell, i) => {
          const chunks = chunksBeside.get(i)
          if (!chunks?.length) return null
          const g = gapBeside(i)
          const pad = 16 / z
          return (
            <div
              key={`plan-${cell.rect.index}`}
              className="deck-plan-gap"
              style={{ left: g.x + pad, top: g.y, width: Math.max(g.w - 2 * pad, 0), maxHeight: g.h, fontSize: chunkPx }}
              onPointerDown={(event) => {
                stopEventPropagation(event)
                const chunkEl = (event.target as HTMLElement).closest('.deck-plan-chunk') as HTMLElement | null
                const markEl = chunkEl?.querySelector('mark.chat-mark') as HTMLElement | null
                if (!chunkEl || !markEl?.dataset.markId) return
                chunkEl.setPointerCapture(event.pointerId)
                drag.current = { el: chunkEl, markId: markEl.dataset.markId, eventId: Number(chunkEl.dataset.msgId), x0: event.clientX, y0: event.clientY, moved: false }
              }}
              onPointerMove={(event) => {
                const d = drag.current
                if (!d) return
                const dx = event.clientX - d.x0
                const dy = event.clientY - d.y0
                if (!d.moved && Math.hypot(dx, dy) < 6) return
                d.moved = true
                d.el.style.transform = `translate(${dx / z}px, ${dy / z}px)`
                d.el.classList.add('deck-plan-dragging')
              }}
              onPointerUp={(event) => {
                const d = drag.current
                drag.current = null
                if (!d?.moved) return
                d.el.style.transform = ''
                d.el.classList.remove('deck-plan-dragging')
                suppressClick.current = true
                // The slide whose box, or the gap beside it, holds the drop.
                const page = editor.screenToPage({ x: event.clientX, y: event.clientY })
                const lx = page.x - shape.x
                const ly = page.y - shape.y
                const target = cells.findIndex((c, k) => {
                  const g = gapBeside(k)
                  const inSlide = lx >= c.rect.x && lx <= c.rect.x + c.rect.width && ly >= c.rect.y && ly <= c.rect.y + c.rect.height
                  const inGap = lx >= g.x && lx <= g.x + g.w && ly >= g.y && ly <= g.y + g.h
                  return inSlide || inGap
                })
                if (target < 0 || target === i) return
                const t = cells[target]
                if (!t.id) { console.warn('[deck-plan] slide has no id; not moved'); return }
                fleetDurable('chat-mark', {
                  from: getHumanId(),
                  event_id: d.eventId,
                  mark_id: d.markId,
                  slide: { id: t.id, n: target + 1, ...(t.title ? { title: t.title } : {}), ...(deckName ? { deck: deckName } : {}) },
                })
                  .then((r: any) => { if (!r?.ok) console.warn('[deck-plan] move refused:', r?.error) })
                  .catch((e: any) => console.warn('[deck-plan] move failed:', e?.message || e))
              }}
              onPointerCancel={() => {
                const d = drag.current
                drag.current = null
                if (d) { d.el.style.transform = ''; d.el.classList.remove('deck-plan-dragging') }
              }}
              onClick={(event) => {
                if (suppressClick.current) { suppressClick.current = false; return }
                const markEl = (event.target as HTMLElement).closest('mark.chat-mark') as HTMLElement | null
                if (markEl) cycleChatMark(markEl, fleetDurable, getHumanId())
              }}
            >
              {chunks.map(({ eventId, mark }) => (
                <div key={mark.id} className="deck-plan-chunk" data-msg-id={eventId}>
                  <span className="message-body" data-chat-marks={JSON.stringify([mark])}>
                    <mark
                      className={`chat-mark chat-mark-${mark.status}${mark.human ? ' chat-mark-human' : ''}`}
                      data-mark-id={mark.id}
                      data-mark-status={mark.status}
                    >{mark.quote}</mark>
                  </span>
                  {mark.slide?.afterId ? <span className="deck-plan-new"> (new slide)</span> : null}
                </div>
              ))}
            </div>
          )
        })}
      </div>
    </HTMLContainer>
  )
}
