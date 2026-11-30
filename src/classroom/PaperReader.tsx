import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AssetRecordType, Tldraw, createShapeId, react, useValue, type Editor, type TLCamera, type TLShapeId, type TLShapePartial } from 'tldraw'
import { LICENSE_KEY } from '../activeConfig'
import { INLINE_ASSETS } from '../inlineAssets'
import { citedRangeFault, fetchText, fileUrl, openPaper, type Paper, type PaperPage } from './paperSource'
import { PAGE_GAP } from '../layoutConstants'
import { readingFraction, readingPage, type ReadingEntry, type ReadingPage } from '../leanReading'
import { CLASSROOM_SHAPE_UTILS } from './classroomShapeUtils'
import { LEAN_LINE, LEAN_TEXT_LEFT, leanQuoteWarning, leanCheckEvidence, leanInterfacePage, leanPage, upstreamPassagePage, type LeanReference, type UpstreamPassage } from './paperLeanSource'
import { CitationGroup, CitationLink, CitationMember, CompactCitationGroup, MarginCitationGroup, citationText, shortName } from './paperLeanCitation'
import { besideOpenCards, cardId, textWidth, type CardKey } from './paperLeanCard'

// A published paper: one immutable snapshot of one paged document, read by a
// signed-out visitor. It makes no Classroom, course, sync or workspace request;
// everything it shows comes from the snapshot's own files.

interface LoadedPage extends PaperPage { x: number; y: number; w: number; h: number; svg: string; reading: ReadingPage | null }

const readerComponents = { PageMenu: null, MainMenu: null, SharePanel: null, CursorChatBubble: null, Toolbar: null, StylePanel: null, NavigationPanel: null, HelpMenu: null, ActionsMenu: null, QuickActions: null }

// The reader is read-only from mount, and tldraw refuses every write while it
// is. A page is installed in one synchronous step that lifts that flag, writes
// the page and restores it; no visitor input can run in between.
function installPage(editor: Editor, write: () => void) {
  editor.updateInstanceState({ isReadonly: false })
  try { editor.run(write, { ignoreShapeLock: true, history: 'ignore' }) } finally { editor.updateInstanceState({ isReadonly: true }) }
}

function svgDataUrl(svg: string) {
  const bytes = new TextEncoder().encode(svg)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return `data:image/svg+xml;base64,${btoa(binary)}`
}

// What a reader opened stays in this browser, as tldraw keeps a canvas: the
// camera and the open cards, for this snapshot only. Storage can be absent
// or refuse; the paper then opens at its start with no cards. A card keeps
// where the reader was when it opened, so its Back still returns there.
type KeptCard = CardKey & { returnCamera?: TLCamera }
interface Kept { camera?: TLCamera; cards?: KeptCard[] }
const keptKey = (paper: Paper) => `tlda-paper:${paper.project}@${paper.revision}`
function readKept(paper: Paper): Kept {
  try { return JSON.parse(localStorage.getItem(keptKey(paper)) || '{}') as Kept } catch { return {} }
}
function writeKept(paper: Paper, kept: Kept) {
  try { localStorage.setItem(keptKey(paper), JSON.stringify(kept)) } catch { /* not kept; the reader still works */ }
}
// Recentering on a newly opened card: the reader's choice, kept the same way.
// On a narrow screen the card would open off screen, so it starts on there.
const RECENTER_KEY = 'tlda-paper:recenter'
function readRecenter() {
  try { const kept = localStorage.getItem(RECENTER_KEY); if (kept !== null) return kept === 'true' } catch { /* default */ }
  return window.innerWidth < 700
}

export function PaperReader() {
  const [paper, setPaper] = useState<Paper | null>(null)
  const [error, setError] = useState('')
  const [recenter, setRecenter] = useState(readRecenter)
  useEffect(() => { void openPaper().then(setPaper).catch(failure => setError((failure as Error).message)) }, [])
  return <main className="classroom-app paper-reader">
    <header className="classroom-toolbar">
      <strong>{paper?.title || 'Paper'}</strong>
      {paper && <a href={fileUrl(`${paper.target}.pdf`)} download>PDF</a>}
      {paper?.revision && <span title={`Published snapshot of revision ${paper.revision}`}>Snapshot {paper.revision.slice(0, 12)}</span>}
      <label className="paper-recenter"><input type="checkbox" checked={recenter} onChange={event => {
        setRecenter(event.target.checked)
        try { localStorage.setItem(RECENTER_KEY, String(event.target.checked)) } catch { /* this visit only */ }
      }} /> Recenter on open</label>
    </header>
    {error && <div role="alert" className="classroom-message">{error}</div>}
    {paper && <PaperPages paper={paper} recenter={recenter} />}
  </main>
}

// Each page's body is an inert document in its own frame, loaded after the
// shape is placed. Watching starts before any page is installed, so every
// frame's load is seen; the paper is shown once the pages in view have
// loaded and painted, not when the pages were merely placed. tldraw draws
// only what is in view: with no page in view (a kept view on a card), there
// is no page frame to wait for.
function watchPageFrames(root: HTMLElement, editor: Editor) {
  let wake = () => {}
  const watched = new WeakSet<HTMLIFrameElement>()
  const watch = (frame: HTMLIFrameElement) => {
    if (watched.has(frame)) return
    watched.add(frame)
    frame.addEventListener('load', () => { frame.dataset.paperLoaded = 'true'; wake() }, { once: true })
  }
  const frames = () => root.querySelectorAll<HTMLIFrameElement>('[data-shape-id^="shape:paper-page-"] iframe')
  const observer = new MutationObserver(() => { frames().forEach(watch); wake() })
  observer.observe(root, { childList: true, subtree: true })
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const inView = () => {
    const culled = editor.getCulledShapes()
    return [...editor.getCurrentPageShapeIds()].filter(id => String(id).startsWith('shape:paper-page-') && !culled.has(id))
  }
  const waiting = () => inView().some(id => !root.querySelector<HTMLIFrameElement>(`[data-shape-id="${id}"]:not(.tl-shape-background) iframe`)?.dataset.paperLoaded)
  return {
    async shown(signal: AbortSignal) {
      await frame(); await frame()
      frames().forEach(watch)
      while (waiting()) {
        signal.throwIfAborted()
        await new Promise<void>(resolve => { wake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
      }
      await frame(); await frame()
    },
    stop: () => observer.disconnect(),
  }
}

function PaperPages({ paper, recenter }: { paper: Paper; recenter: boolean }) {
  const section = useRef<HTMLElement>(null)
  const [shown, setShown] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [pages, setPages] = useState<LoadedPage[]>([])
  const [progress, setProgress] = useState('Loading paper…')
  const [error, setError] = useState('')
  // A citation whose card was refused, with the reason, shown on its lozenge.
  const [refused, setRefused] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!editor || !section.current) return
    const abort = new AbortController()
    const frames = watchPageFrames(section.current, editor)
    const kept = readKept(paper)
    setShown(false)
    void (async () => {
      const width = Math.max(...paper.pages.map(page => page.width))
      let top = 16
      const loaded: LoadedPage[] = []
      for (const [index, page] of paper.pages.entries()) {
        const svg = await fetchText(page.file, abort.signal)
        abort.signal.throwIfAborted()
        const w = page.width, h = page.height
        const assetId = AssetRecordType.createId(`paper-page-${index}`)
        const id = createShapeId(`paper-page-${index}`)
        const y = top
        installPage(editor, () => {
          editor.store.put([{ id: assetId, typeName: 'asset', type: 'image', meta: {}, props: {
            name: page.file, src: svgDataUrl(svg), w, h, mimeType: 'image/svg+xml', isAnimated: false,
          } }])
          // Classroom's existing read-only SVG page, which reads its bytes
          // from the asset carrying this shape's id.
          if (!editor.getShape(id)) editor.createShape({ id, type: 'svg-page', x: 16, y, isLocked: true, props: { w, h, pageIndex: index } } as unknown as TLShapePartial)
        })
        if (!editor.getShape(id)) throw new Error(`Page ${index + 1} (${page.file}) could not be placed on the reader.`)
        loaded.push({ ...page, x: 16, y: top, w, h, svg, reading: readingPage(paper.project, svg) })
        if (index === 0) editor.setCamera(kept.camera || { x: 0, y: 0, z: Math.max(0.1, Math.min(1.5, (editor.getViewportScreenBounds().w - 32) / (width + 32))) })
        top += h + PAGE_GAP
        setProgress(`Loaded page ${index + 1} of ${paper.pages.length}`)
      }
      setPages(loaded)
      if (kept.camera) editor.setCamera(kept.camera)
      // The cards this browser had open.
      for (const { returnCamera, ...card } of kept.cards || []) await (card.view === 'interface' ? openInterface : card.view === 'upstream' ? openUpstream : openCard)(editor, paper, loaded, card, { recenter: false, signal: abort.signal, returnCamera }).catch(() => {})
      keep(editor, paper)
      await frames.shown(abort.signal)
      setShown(true)
      document.documentElement.dataset.paperReady = 'true'
    })().catch(failure => { if (!abort.signal.aborted) setError((failure as Error).message) })
    // The camera is kept as the reader moves, a moment after it settles, and
    // at once when the page is left or hidden: a reload or Back within that
    // moment must not restore the camera from before the last move.
    let pending = 0
    const stopCamera = react('keep paper camera', () => {
      editor.getCamera()
      clearTimeout(pending)
      pending = window.setTimeout(() => { pending = 0; keep(editor, paper) }, 300)
    })
    const flush = () => { if (pending) { clearTimeout(pending); pending = 0; keep(editor, paper) } }
    const flushIfHidden = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flushIfHidden)
    return () => {
      abort.abort(); frames.stop(); stopCamera(); clearTimeout(pending)
      window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', flushIfHidden)
      delete document.documentElement.dataset.paperReady
    }
  }, [editor, paper])
  useEffect(() => {
    if (!editor) return
    const close = (event: Event) => {
      const id = (event as CustomEvent<string>).detail as TLShapeId
      if (!String(id).startsWith('shape:paper-lean-')) return
      installPage(editor, () => editor.deleteShape(id))
      keep(editor, paper)
    }
    window.addEventListener(CARD_CLOSE, close)
    return () => window.removeEventListener(CARD_CLOSE, close)
  }, [editor, paper])
  const open = useCallback((page: LoadedPage, entry: ReadingEntry) => {
    if (!editor) return
    const key = `${page.file}#${entry.path}:${entry.startLine}`
    // A claim whose block declares one Lean endpoint opens its interface;
    // its source is one step further. Any other block opens its source.
    const card: CardKey = { page: page.file, path: entry.path, line: entry.startLine, endLine: entry.endLine, label: entry.label }
    // Either card returns to where the reader was: an interface takes the
    // camera itself, and a source opened directly is given it here.
    void (entry.check?.name ? openInterface(editor, paper, pages, { ...card, view: 'interface' }, { recenter }) : openCard(editor, paper, pages, card, { recenter, returnCamera: editor.getCamera() }))
      .then(() => keep(editor, paper)).catch(failure => setRefused(current => ({ ...current, [key]: (failure as Error).message })))
  }, [editor, paper, pages, recenter])
  // Source takes the interface's place: one step deeper, where the reader is
  // already looking, still able to go back to the paper.
  const openSource = useCallback((card: CardKey) => {
    if (!editor) return
    const source: CardKey = { page: card.page, path: card.path, line: card.line, endLine: card.endLine, label: card.label }
    const from = editor.getShape(cardId(card))
    const returnCamera = (from?.meta as { returnCamera?: TLCamera } | undefined)?.returnCamera
    if (from) installPage(editor, () => editor.deleteShape(from.id))
    void openCard(editor, paper, pages, source, { recenter, returnCamera }).then(() => keep(editor, paper))
      .catch(failure => {
        // The source was refused: the interface is put back as it was, so
        // the claim is never left with neither card.
        if (from && !editor.getShape(from.id)) installPage(editor, () => editor.createShape(from as unknown as TLShapePartial))
        keep(editor, paper)
        setRefused(current => ({ ...current, [`${source.page}#${source.path}:${source.line}`]: (failure as Error).message }))
      })
  }, [editor, paper, pages, recenter])
  // An author mapping's passage in another project opens beside the claim's
  // interface. Back from it returns to the interface; Back from there, to the paper.
  const openPassage = useCallback((claim: CardKey, passage: UpstreamPassage) => {
    if (!editor) return
    const card: CardKey = { page: claim.page, path: claim.path, line: claim.line, endLine: claim.endLine, label: claim.label, view: 'upstream', upstream: `${passage.project}:${passage.label}` }
    void openUpstream(editor, paper, pages, card, { recenter, returnCamera: editor.getCamera() }).then(() => keep(editor, paper))
      .catch(failure => setRefused(current => ({ ...current, [`${card.page}#${card.path}:${card.line}`]: (failure as Error).message })))
  }, [editor, paper, pages, recenter])
  // The paper itself is a focus destination: after a reference jump to a
  // place no citation marks, focus lands on the paper, not on a stale control.
  return <section ref={section} className="classroom-reader" aria-label={paper.title} tabIndex={-1}>
    <Tldraw shapeUtils={CLASSROOM_SHAPE_UTILS} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={readerComponents} forceMobile
      onMount={mounted => { mounted.updateInstanceState({ isReadonly: true }); setEditor(mounted); return () => setEditor(null) }} />
    {editor && <LeanCitations editor={editor} paper={paper} pages={pages} refused={refused} onOpen={open} />}
    {editor && <CardControls editor={editor} paper={paper} pages={pages} paperRegion={section} onSource={openSource} onPassage={openPassage} />}
    {!shown && !error && <div className="classroom-media-progress" role="status">{progress}</div>}
    {error && <div className="classroom-message" role="alert">{error}</div>}
  </section>
}

const CARD_CLOSE = 'paper-lean-card-close'
// Centre the view on a canvas point at the current zoom, from the screen's own
// size: tldraw's page-space viewport size can lag the container it measures.
function centreOn(editor: Editor, point: { x: number; y: number }) {
  const zoom = editor.getZoomLevel()
  const screen = editor.getViewportScreenBounds()
  editor.setCamera({ x: screen.w / zoom / 2 - point.x, y: screen.h / zoom / 2 - point.y, z: zoom })
}
function keep(editor: Editor, paper: Paper) {
  const cards = editor.getCurrentPageShapes().filter(shape => String(shape.id).startsWith('shape:paper-lean-'))
    .flatMap(shape => {
      const { card, returnCamera } = shape.meta as { card?: CardKey; returnCamera?: TLCamera }
      return card ? [{ ...card, ...(returnCamera ? { returnCamera } : {}) }] : []
    })
  writeKept(paper, { camera: editor.getCamera(), cards })
}

// A cited passage's Lean file as a page on the canvas, just right of the
// paper and level with the passage. The file is the snapshot's own copy,
// checked against the SHA-256 the page cites, and its cited range must lie in
// it; otherwise nothing is placed and the reason is shown.
function citedEntry(pages: LoadedPage[], card: CardKey) {
  const page = pages.find(candidate => candidate.file === card.page) || pages.find(candidate => candidate.reading?.entries.some(entry => entry.path === card.path && entry.startLine === card.line))
  const entry = page?.reading?.entries.find(candidate => candidate.path === card.path && candidate.startLine === card.line
    && (card.endLine === undefined || candidate.endLine === card.endLine) && (!card.label || candidate.label === card.label))
  if (!page || !entry) throw new Error(`This paper does not cite ${card.path} at line ${card.line}.`)
  return { page, entry }
}

// A claim's Lean interface, just right of the paper and level with the claim:
// its statement and status. It remembers where the reader was when it opened,
// so Back to paper returns there.
async function openInterface(editor: Editor, paper: Paper, pages: LoadedPage[], card: CardKey, { recenter, returnCamera }: { recenter: boolean; signal?: AbortSignal; returnCamera?: TLCamera }) {
  const { page, entry } = citedEntry(pages, card)
  const check = entry.check
  if (!check?.name) throw new Error(`${paper.references[entry.label]?.name || entry.label} has no Lean endpoint.`)
  const placed: CardKey = { page: page.file, path: entry.path, line: entry.startLine, endLine: entry.endLine, label: entry.label, view: 'interface' }
  const id = cardId(placed)
  const fraction = readingFraction(new DOMParser().parseFromString(page.svg, 'image/svg+xml').documentElement as unknown as SVGSVGElement, entry)
  const citedY = page.y + (fraction ?? 0) * page.h
  if (!editor.getShape(id)) {
    const view = leanInterfacePage({ check, name: paper.references[entry.label]?.name || null, label: entry.label, revision: paper.revision, measure: textWidth })
    const top = citedY - 26
    const open = editor.getCurrentPageShapes().filter(shape => String(shape.id).startsWith('shape:paper-lean-'))
      .map(shape => editor.getShapePageBounds(shape.id)).filter((bounds): bounds is NonNullable<typeof bounds> => !!bounds)
    const right = besideOpenCards(besidePaper(editor, paper, pages), top, { w: view.cssW, h: view.cssH }, open)
    installPage(editor, () => editor.createShape({ id, type: 'html-snapshot', x: right, y: top, meta: { card: placed, references: [], returnCamera: returnCamera ?? editor.getCamera(), check: check.status },
      props: { w: view.cssW, h: view.cssH, cssW: view.cssW, cssH: view.cssH, html: view.html, label: `${paper.references[entry.label]?.name || entry.label} · Lean interface` } } as unknown as TLShapePartial))
  }
  const shape = editor.getShapePageBounds(id)
  if (recenter && shape) centreOn(editor, { x: shape.x + Math.min(shape.w, editor.getViewportScreenBounds().w / editor.getZoomLevel()) / 2, y: citedY })
}

async function openCard(editor: Editor, paper: Paper, pages: LoadedPage[], card: CardKey, { recenter, signal, returnCamera }: { recenter: boolean; signal?: AbortSignal; returnCamera?: TLCamera }) {
  const { page, entry } = citedEntry(pages, card)
  const placed: CardKey = { page: page.file, path: entry.path, line: entry.startLine, endLine: entry.endLine, label: entry.label }
  const id = cardId(placed)
  const fraction = readingFraction(new DOMParser().parseFromString(page.svg, 'image/svg+xml').documentElement as unknown as SVGSVGElement, entry)
  const citedY = page.y + (fraction ?? 0) * page.h
  if (!editor.getShape(id)) {
    const text = await fetchText(`source/${entry.path}`, signal)
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
    const actual = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    if (actual !== entry.sha256) throw new Error(`The published ${entry.path} has SHA-256 ${actual}, but the paper cites ${entry.sha256}; it is not shown.`)
    const fault = citedRangeFault(entry, text)
    if (fault) throw new Error(fault)
    const lean = leanPage({ text, path: entry.path, start: entry.startLine, end: entry.endLine, name: paper.references[entry.label]?.name || null,
      part: entry.part, status: entry.status, revision: paper.revision,
      // A claim with a Lean endpoint: the check's evidence, one line. A stale
      // check ran on other bytes than the published file shown here.
      evidence: entry.check?.name ? leanCheckEvidence(entry.check) + (entry.check.status === 'stale' ? ' · the file shown is the current one, not the one checked' : '') : null,
      names: Object.fromEntries(Object.entries(paper.references).map(([label, reference]) => [label, reference.name])), measure: textWidth })
    // Clear of the citation links, which sit just past the page edge, and of
    // any card already open there: a second card for one passage goes beside it.
    const top = citedY - lean.citedTop
    const open = editor.getCurrentPageShapes().filter(shape => String(shape.id).startsWith('shape:paper-lean-'))
      .map(shape => editor.getShapePageBounds(shape.id)).filter((bounds): bounds is NonNullable<typeof bounds> => !!bounds)
    const right = besideOpenCards(besidePaper(editor, paper, pages), top, { w: lean.cssW, h: lean.cssH }, open)
    signal?.throwIfAborted()
    installPage(editor, () => editor.createShape({ id, type: 'html-snapshot', x: right, y: top, meta: { card: placed, references: lean.references, ...(returnCamera ? { returnCamera } : {}) },
      props: { w: lean.cssW, h: lean.cssH, cssW: lean.cssW, cssH: lean.cssH, html: lean.html, label: `${paper.references[entry.label]?.name || entry.path} · Lean` } } as unknown as TLShapePartial))
  } else if (returnCamera) {
    // Already open, reached again from its interface: Back returns to where
    // the reader is now, not to where the card was first opened from.
    const existing = editor.getShape(id)!
    installPage(editor, () => editor.updateShape({ id, type: existing.type, meta: { ...existing.meta, returnCamera } } as unknown as TLShapePartial))
  }
  const shape = editor.getShapePageBounds(id)
  if (recenter && shape) centreOn(editor, { x: shape.x + Math.min(shape.w, editor.getViewportScreenBounds().w / editor.getZoomLevel()) / 2, y: citedY })
}

// The other projects' passages this snapshot carries for a claim's author
// mappings: only those its check names, in the check's order.
function claimPassages(paper: Paper, pages: LoadedPage[], card: CardKey) {
  let entry: ReadingEntry | undefined
  try { entry = citedEntry(pages, card).entry } catch { return [] }
  return (entry.check?.mappings || []).flatMap(mapping => paper.upstream.filter(passage => passage.project === mapping.project && passage.label === mapping.label))
}

// An author mapping's passage in another project: the snapshot's own copy of
// that project's page, checked against the SHA-256 the snapshot recorded.
async function openUpstream(editor: Editor, paper: Paper, pages: LoadedPage[], card: CardKey, { recenter, signal, returnCamera }: { recenter: boolean; signal?: AbortSignal; returnCamera?: TLCamera }) {
  const passage = claimPassages(paper, pages, card).find(candidate => `${candidate.project}:${candidate.label}` === card.upstream)
  if (!passage) throw new Error(`This paper carries no passage for ${card.upstream}.`)
  const id = cardId(card)
  if (!editor.getShape(id)) {
    const svg = await fetchText(passage.file, signal)
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(svg)))
    const actual = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    if (actual !== passage.sha256) throw new Error(`The published ${passage.file} has SHA-256 ${actual}, but the paper recorded ${passage.sha256}; it is not shown.`)
    const view = upstreamPassagePage({ passage, svg })
    const interfaceCard = editor.getShapePageBounds(cardId({ ...card, view: 'interface', upstream: undefined }))
    const top = interfaceCard ? interfaceCard.y : 16
    const open = editor.getCurrentPageShapes().filter(shape => String(shape.id).startsWith('shape:paper-lean-'))
      .map(shape => editor.getShapePageBounds(shape.id)).filter((bounds): bounds is NonNullable<typeof bounds> => !!bounds)
    const right = besideOpenCards(interfaceCard ? interfaceCard.maxX + 24 : besidePaper(editor, paper, pages), top, { w: view.cssW, h: view.cssH }, open)
    signal?.throwIfAborted()
    installPage(editor, () => editor.createShape({ id, type: 'html-snapshot', x: right, y: top, meta: { card, references: [], ...(returnCamera ? { returnCamera } : {}) },
      props: { w: view.cssW, h: view.cssH, cssW: view.cssW, cssH: view.cssH, html: view.html, label: `${view.title} · ${view.line}` } } as unknown as TLShapePartial))
  }
  const shape = editor.getShapePageBounds(id)
  if (recenter && shape) centreOn(editor, { x: shape.x + Math.min(shape.w, editor.getViewportScreenBounds().w / editor.getZoomLevel()) / 2, y: shape.y + shape.h / 2 })
}

// Each cited passage's place, just past its page's right edge and level with
// it. Citations of one passage share its place: they sit side by side.
function citationGroups(pages: LoadedPage[]) {
  const byPlace = new Map<string, { page: LoadedPage; entry: ReadingEntry; key: string; x: number; y: number }[]>()
  for (const page of pages) {
    if (!page.reading) continue
    const root = new DOMParser().parseFromString(page.svg, 'image/svg+xml').documentElement as unknown as SVGSVGElement
    page.reading.entries.forEach((entry, index) => {
      const fraction = readingFraction(root, entry)
      if (fraction === null) return
      const point = { page, entry, key: `${page.file}#${index}`, x: page.x + page.w, y: page.y + fraction * page.h }
      const place = `${page.file}:${Math.round(point.y)}`
      byPlace.set(place, [...(byPlace.get(place) || []), point])
    })
  }
  return [...byPlace.entries()]
}

// A citation link is one 20 px line. Groups closer than that on screen, at
// the current zoom, are drawn as one group (merged: true): no link is ever
// drawn over another.
const LINK_HEIGHT = 20
// A margin link is one compact-row link high (paperLean.css).
const MARGIN_LINK_HEIGHT = 24
type CitationPoint = ReturnType<typeof citationGroups>[number][1][number]
function closeGroupsMerged(groups: ReturnType<typeof citationGroups>, zoom: number) {
  const merged: { place: string; points: CitationPoint[]; merged: boolean }[] = []
  for (const [place, group] of [...groups].sort((a, b) => a[1][0].y - b[1][0].y)) {
    const last = merged.at(-1)
    if (last && last.points[0].page === group[0].page && (group[0].y - last.points[0].y) * zoom < LINK_HEIGHT) { last.points.push(...group); last.merged = true }
    else merged.push({ place, points: [...group], merged: false })
  }
  return merged
}

// A citation link's width, drawn alone with its full label (and its warning
// mark, if it shows one), measured once per label as the links draw it.
const linkWidths = new Map<string, number>()
function fullLinkWidth(name: string | null, warned: boolean) {
  const text = `${citationText(name)}${warned ? ' \u26a0' : ''}`
  const known = linkWidths.get(text)
  if (known !== undefined) return known
  const layer = document.querySelector('.paper-reader .paper-lean-citations')
  if (!layer) return 0
  const link = document.createElement('button')
  link.className = 'paper-lean-citation'
  link.style.visibility = 'hidden'
  link.textContent = text
  layer.append(link)
  const width = link.offsetWidth
  link.remove()
  linkWidths.set(text, width)
  return width
}

// Where a card opens: 96 past the paper's right edge and, at the zoom it opens
// at, past the widest group of citation links too. The links keep their screen
// size at any zoom, so on a narrow screen, zoomed out, 96 alone put the card
// under them. Each group is measured as the links draw it, each link with a
// warning mark, the widest it can draw.
function besidePaper(editor: Editor, paper: Paper, pages: LoadedPage[]) {
  const edge = Math.max(...pages.map(page => page.x + page.w))
  const layer = document.querySelector('.paper-reader .paper-lean-citations')
  let widest = 0
  for (const { points: group, merged } of layer ? closeGroupsMerged(citationGroups(pages), editor.getZoomLevel()) : []) {
    // A merged row ends where its widest member, drawn alone, would.
    if (merged) { widest = Math.max(widest, ...group.map(point => fullLinkWidth(paper.references[point.entry.label]?.name || null, true))); continue }
    const probe = document.createElement('div')
    probe.className = 'paper-lean-citation-group'
    probe.style.visibility = 'hidden'
    for (const point of group) {
      const link = document.createElement('button')
      link.className = 'paper-lean-citation'
      link.textContent = `${citationText(paper.references[point.entry.label]?.name || null)} \u26a0`
      probe.append(link)
    }
    layer!.append(probe)
    widest = Math.max(widest, probe.offsetWidth)
    probe.remove()
  }
  // The links start 4 px past the edge; the card keeps 16 px clear of them.
  return edge + Math.max(96, (4 + widest + 16) / editor.getZoomLevel())
}

// One link per cited passage, at the passage's place on its page. Positions
// follow the camera, so they stay on the passage while the reader pans.
function LeanCitations({ editor, paper, pages, refused, onOpen }: { editor: Editor; paper: Paper; pages: LoadedPage[]; refused: Record<string, string>; onOpen: (page: LoadedPage, entry: ReadingEntry) => void }) {
  // Read so the links re-render when the camera moves.
  useValue('paper camera', () => editor.getCamera(), [editor])
  const zoom = useValue('paper zoom', () => editor.getZoomLevel(), [editor])
  const groups = useMemo(() => citationGroups(pages), [pages])
  const { w: viewportWidth, h: viewportHeight } = editor.getViewportScreenBounds()
  // Margin stacks run down one column, top to bottom: a stack starts below
  // the one above it, so no link is drawn over another.
  let marginBottom = -Infinity
  return <div className="paper-lean-citations" aria-label="Lean citations">{closeGroupsMerged(groups, zoom).map(({ place, points: group, merged }) => {
    const at = editor.pageToViewport({ x: group[0].x, y: group[0].y })
    // Off screen, a citation leaves the tab order: Tab never lands on something unseen.
    const inView = at.y - 10 >= 0 && at.y + 10 <= viewportHeight && at.x + 4 < viewportWidth
    const nameOf = (point: CitationPoint) => paper.references[point.entry.label]?.name || null
    const refusalAt = (point: CitationPoint) => refused[`${point.page.file}#${point.entry.path}:${point.entry.startLine}`] || null
    // Beside the page there is room for the full links; where there is not
    // (the page's edge at or near the screen's), they move into its margin.
    const besideWidth = merged
      ? Math.max(...group.map(point => fullLinkWidth(nameOf(point), !!(refusalAt(point) || leanQuoteWarning(point.entry.status)))))
      : group.reduce((sum, point) => sum + fullLinkWidth(nameOf(point), !!(refusalAt(point) || leanQuoteWarning(point.entry.status))) + 4, 0)
    if (at.x + 4 + besideWidth > viewportWidth - 4) {
      const top = Math.max(at.y - 12, marginBottom)
      marginBottom = top + MARGIN_LINK_HEIGHT * group.length
      return <MarginCitationGroup key={`${place}:${group.map(point => point.key).join(',')}`} right={Math.max(4, viewportWidth - Math.min(at.x, viewportWidth) + 4)} top={top}>{group.map(point =>
        <CitationMember key={point.key} entry={point.entry} name={nameOf(point)} text="Lean" tabbable={inView} refusal={refusalAt(point)}
          onOpen={() => onOpen(point.page, point.entry)} />)}</MarginCitationGroup>
    }
    if (merged) {
      // Nearby passages' citations, compact: "Lean · Thm 1 · 2", one link per
      // citation, ending where the widest of them would end drawn alone.
      const refusalOf = (point: CitationPoint) => refused[`${point.page.file}#${point.entry.path}:${point.entry.startLine}`] || null
      const right = Math.min(at.x + 4 + Math.max(...group.map(point => fullLinkWidth(nameOf(point), !!(refusalOf(point) || leanQuoteWarning(point.entry.status))))), viewportWidth - 4)
      const kindOf = (name: string | null) => name?.match(/^\S+/)?.[0] ?? null
      return <CompactCitationGroup key={`${place}:${group.map(point => point.key).join(',')}`} right={right} top={at.y - 12}>{group.map((point, index) => {
        const name = nameOf(point)
        const short = name ? shortName(name) : point.entry.label
        // After the first, a claim of the same kind shows only its number.
        const text = index === 0 ? short : `· ${name && kindOf(name) === kindOf(nameOf(group[0])) ? name.replace(/^\S+\s+/, '') : short}`
        return <CitationMember key={point.key} entry={point.entry} name={name} text={text} tabbable={inView}
          refusal={refused[`${point.page.file}#${point.entry.path}:${point.entry.startLine}`] || null}
          onOpen={() => onOpen(point.page, point.entry)} />
      })}</CompactCitationGroup>
    }
    // Keyed by its members: a group whose members change is measured afresh.
    return <CitationGroup key={`${place}:${group.map(point => point.key).join(',')}`} left={at.x + 4} top={at.y - 10} viewportWidth={viewportWidth}>{group.map(point =>
      <CitationLink key={point.key} entry={point.entry} name={paper.references[point.entry.label]?.name || null} tabbable={inView}
        refusal={refused[`${point.page.file}#${point.entry.path}:${point.entry.startLine}`] || null}
        onOpen={() => onOpen(point.page, point.entry)} />)}</CitationGroup>
  })}</div>
}

// Where a label is in the paper: the cited passage itself where a page
// cites it, otherwise the top of the page it is on.
function labelPoint(paper: Paper, pages: LoadedPage[], label: string) {
  for (const page of pages) {
    const entry = page.reading?.entries.find(candidate => candidate.label === label)
    if (!entry) continue
    const fraction = readingFraction(new DOMParser().parseFromString(page.svg, 'image/svg+xml').documentElement as unknown as SVGSVGElement, entry)
    if (fraction !== null) return { x: page.x + page.w / 2, y: page.y + fraction * page.h, pageTop: false }
  }
  const number = paper.references[label]?.page
  const page = number ? pages[number - 1] : undefined
  return page ? { x: page.x + page.w / 2, y: page.y, pageTop: true } : null
}

// A card's control row: the close control (26 px, in the card's top right
// corner, 4 px in) and, left of it, its actions; 34 px from the card's top
// to the row's foot. Below MIN_TARGET a control is no longer reliably
// tappable (WCAG 2.2, target size minimum: 24 px).
const CONTROL = 26
const CONTROL_INSET = 34
const CONTROL_ROW = 34
const MIN_TARGET = 24
// An action's width as .paper-lean-action draws it: 12 px of the reader's
// face, 6 px padding each side.
// Measured once per text.
let actionMeasure: CanvasRenderingContext2D | null = null
const actionWidths = new Map<string, number>()
function actionWidth(text: string) {
  const known = actionWidths.get(text)
  if (known !== undefined) return known
  actionMeasure ??= document.createElement('canvas').getContext('2d')
  if (!actionMeasure) return 0
  actionMeasure.font = `12px ${getComputedStyle(document.querySelector('.paper-reader') || document.body).fontFamily}`
  const width = actionMeasure.measureText(text).width + 12
  actionWidths.set(text, width)
  return width
}

// Each open card's controls, following the camera: its close control at the
// top right, and over each line that refers to a label, a link to it.
function CardControls({ editor, paper, pages, paperRegion, onSource, onPassage }: { editor: Editor; paper: Paper; pages: LoadedPage[]; paperRegion: React.RefObject<HTMLElement | null>; onSource: (card: CardKey) => void; onPassage: (card: CardKey, passage: UpstreamPassage) => void }) {
  const cards = useValue('paper lean cards', () => editor.getCurrentPageShapes().filter(shape => String(shape.id).startsWith('shape:paper-lean-'))
    .map(shape => {
      const meta = shape.meta as { references?: LeanReference[]; card?: CardKey; returnCamera?: TLCamera }
      return { id: shape.id, bounds: editor.getShapePageBounds(shape.id), references: meta.references || [], card: meta.card, returnCamera: meta.returnCamera }
    }), [editor])
  const zoom = useValue('paper zoom', () => editor.getZoomLevel(), [editor])
  const screenWidth = useValue('paper screen width', () => editor.getViewportScreenBounds().w, [editor])
  const screenHeight = useValue('paper screen height', () => editor.getViewportScreenBounds().h, [editor])
  useValue('paper camera', () => editor.getCamera(), [editor])
  // Only what is on screen is in the tab order.
  const inView = (x: number, y: number, w: number, h: number) => x + w > 0 && x < screenWidth && y >= 0 && y + h <= screenHeight
  // After a jump, focus goes where the reader now is: the label's own
  // citation if one is on screen, otherwise the paper.
  const focusDestination = (label: string) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const citation = [...document.querySelectorAll<HTMLButtonElement>('.paper-lean-citation')].find(button => {
      const box = button.getBoundingClientRect()
      return button.dataset.label === label && box.bottom > 0 && box.top < window.innerHeight && box.right > 0 && box.left < window.innerWidth
    })
    ;(citation || paperRegion.current)?.focus({ preventScroll: true })
  }))
  // Each card's controls, laid out: at full size while its row fits inside
  // the card; scaled down with the card below that, to no less than a
  // tappable size; hidden below that, the card then one target that zooms
  // to it. So a card's controls never reach past its own card onto a
  // neighbour's.
  const laid = cards.flatMap(card => {
    if (!card.bounds) return []
    const at = editor.pageToViewport({ x: card.bounds.x, y: card.bounds.y })
    const right = editor.pageToViewport({ x: card.bounds.maxX, y: card.bounds.y })
    const claim = card.card && (card.card.view === 'interface' || card.returnCamera) ? card.card : null
    // A passage's Back names what is where it returns: the claim's
    // interface, or its source once Source has taken the interface's place.
    const claimCard = claim && { page: claim.page, path: claim.path, line: claim.line, endLine: claim.endLine, label: claim.label }
    const backTo = !claim || !claimCard ? null : claim.view !== 'upstream' ? 'paper'
      : cards.some(open => open.id === cardId({ ...claimCard, view: 'interface' })) ? 'interface'
      : cards.some(open => open.id === cardId(claimCard)) ? 'source' : null
    const actions = claim ? [...(claim.view === 'interface' ? ['Source'] : []), backTo ? `Back to ${backTo}` : 'Back'] : []
    const row = CONTROL_INSET + (actions.length ? actions.reduce((sum, text) => sum + actionWidth(text), 0) + 4 * (actions.length - 1) + 4 : 0)
    const fit = Math.min(1, (right.x - at.x) / row, card.bounds.h * zoom / CONTROL_ROW)
    const scale = fit * CONTROL >= MIN_TARGET ? fit : 0
    return [{ card, at, right, claim, backTo, scale }]
  })
  // A hidden card's target is a strip where its control row was, a tappable
  // height tall: the rest of the card stays canvas, so a pinch or pan that
  // starts over it reaches the canvas. Drawn first, so no card's controls
  // are ever under it; among the targets, the card drawn on top is last.
  const hidden = laid.filter(({ scale }) => !scale)
    .sort((a, b) => (editor.getShape(a.card.id)?.index ?? '') < (editor.getShape(b.card.id)?.index ?? '') ? -1 : 1)
  return <div className="paper-lean-citations">{hidden.map(({ card, at, right }) => {
    // At the card's top, or, with that above the view while some of the card
    // is on screen, at the view's top: a card partly above the view can still
    // be tapped and reached by Tab.
    const top = at.y + card.bounds!.h * zoom > 0 ? Math.max(at.y, 0) : at.y
    return <button key={`zoom:${card.id}`} type="button" className="paper-lean-zoom" data-card={card.id}
      aria-label={`Zoom to ${card.card ? paper.references[card.card.label]?.name || card.card.label : 'this card'}`} title="Zoom to this card"
      tabIndex={inView(at.x, top, right.x - at.x, MIN_TARGET) ? 0 : -1}
      style={{ left: at.x, top, width: right.x - at.x, height: MIN_TARGET }}
      onClick={() => {
        // Its width fills the screen, at no more than full size; its top left
        // at the top left of the view. Focus then goes to its close control.
        const bounds = card.bounds!
        const z = Math.min(1, (screenWidth - 32) / bounds.w)
        editor.setCamera({ x: 16 / z - bounds.x, y: 16 / z - bounds.y, z })
        requestAnimationFrame(() => requestAnimationFrame(() =>
          document.querySelector<HTMLButtonElement>(`.paper-lean-close[data-card="${card.id}"]`)?.focus({ preventScroll: true })))
      }} />
  })}
  {laid.filter(({ scale }) => scale).map(({ card, at, right, claim, backTo, scale }) => {
    const transform = scale < 1 ? `scale(${scale})` : undefined
    return <div key={card.id}>
      <button type="button" className="paper-lean-close" aria-label="Close Lean file" title="Close"
        data-card={card.id} style={{ left: right.x - 30 * scale, top: at.y + 4 * scale, ...(transform ? { transform, transformOrigin: '0 0' } : {}) }} tabIndex={inView(right.x - 30 * scale, at.y + 4 * scale, 26 * scale, 26 * scale) ? 0 : -1}
        onClick={() => window.dispatchEvent(new CustomEvent(CARD_CLOSE, { detail: card.id }))}>×</button>
      {claim && (() => {
        const tabbable = inView(right.x - 220 * scale, at.y + 4 * scale, 186 * scale, 26 * scale)
        // Left of the close control: the claim's source, one step deeper,
        // and the way back to where the reader was reading.
        // The author's mapped passages take a row of their own just above the
        // card, growing upward, so a long project:label never pushes Source
        // off a narrow screen and never covers the card's own text. The row
        // wraps within the screen: its right edge on screen, its width no
        // more than the room to the screen's left edge.
        const passages = claim.view === 'interface' ? claimPassages(paper, pages, claim) : []
        const passagesTabbable = inView(right.x - 220 * scale, at.y - 30 * scale, 186 * scale, 26 * scale)
        const passagesRight = Math.min(screenWidth, right.x - 34 * scale)
        return <>{passages.length > 0 && <div className="paper-lean-card-actions paper-lean-passages" data-card={card.id}
          style={{ right: screenWidth - passagesRight, bottom: screenHeight - (at.y - 4 * scale), maxWidth: Math.max(0, passagesRight) / scale, ...(transform ? { transform, transformOrigin: '100% 100%' } : {}) }}>
          {passages.map(passage =>
            <button key={`${passage.project}:${passage.label}`} type="button" className="paper-lean-action" tabIndex={passagesTabbable ? 0 : -1}
              data-upstream={`${passage.project}:${passage.label}`}
              title={`The passage the author mapped this claim onto, in ${passage.project} at its revision when published; not checked`}
              onClick={() => onPassage(claim, passage)}>{passage.project}:{passage.label}</button>)}
        </div>}
        <div className="paper-lean-card-actions" data-card={card.id} style={{ right: screenWidth - (right.x - 34 * scale), top: at.y + 4 * scale, ...(transform ? { transform, transformOrigin: '100% 0' } : {}) }}>
          {claim.view === 'interface' && <button type="button" className="paper-lean-action" tabIndex={tabbable ? 0 : -1} title="Open the Lean source and the check's evidence"
            onClick={() => onSource(claim)}>Source</button>}
          <button type="button" className="paper-lean-action" tabIndex={tabbable ? 0 : -1} disabled={!card.returnCamera}
            title={backTo === 'paper' ? 'Return to where you were reading' : backTo ? `Return to the claim's Lean ${backTo}` : 'Return to where you opened this passage'}
            onClick={() => {
              if (!card.returnCamera) return
              editor.setCamera(card.returnCamera)
              focusDestination(claim.label)
            }}>{backTo ? `Back to ${backTo}` : 'Back'}</button>
        </div></>
      })()}
      {card.references.map(reference => {
        const target = labelPoint(paper, pages, reference.label)
        // The link covers its own reference: measured in the card's code
        // font, from the text before it on the line; clipped to the screen.
        const start = at.x + (LEAN_TEXT_LEFT + textWidth(reference.before)) * zoom
        const end = Math.min(start + textWidth(reference.text) * zoom, right.x)
        // Off screen it keeps its natural place: the reader cannot scroll
        // (overflow: clip), and a focused link must not vanish under focus.
        const visible = Math.min(screenWidth, end) - Math.max(0, start)
        const left = visible > 0 ? Math.max(0, start) : start
        const width = visible > 0 ? visible : textWidth(reference.text) * zoom
        const name = paper.references[reference.label]?.name || `\\ref{${reference.label}}`
        // A wrapped reference's later pieces are pointer targets only: its
        // first piece is the one keyboard stop and the one name read aloud.
        const continuation = (reference.piece ?? 0) > 0
        return <button key={`${reference.line}:${reference.top}:${reference.before.length}:${reference.label}`} type="button" className="paper-lean-reference" disabled={!target}
          data-card={card.id} data-label={reference.label} data-piece={reference.piece ?? 0} data-occurrence={reference.occurrence}
          {...(continuation ? {
            tabIndex: -1, 'aria-hidden': true,
            // A hidden piece never takes focus: pressing it keeps focus where it
            // was; activating it moves focus to the destination, as the named piece does.
            onPointerDown: (event: React.PointerEvent) => event.preventDefault(),
            onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
          } : { 'aria-label': `Go to ${name} in the paper`, tabIndex: inView(left, at.y + reference.top * zoom, width, LEAN_LINE * zoom) ? 0 : -1 })}
          title={target ? `Go to ${name} in the paper` : `${name} is not in this paper`}
          style={{ left, top: at.y + reference.top * zoom, width, height: LEAN_LINE * zoom }}
          onClick={() => {
            if (!target) return
            // A page's top goes to the top of the view; a passage to its middle.
            centreOn(editor, { x: target.x, y: target.pageTop ? target.y + editor.getViewportScreenBounds().h / editor.getZoomLevel() / 2 - 16 : target.y })
            focusDestination(reference.label)
          }} />
      })}
    </div>
  })}</div>
}
