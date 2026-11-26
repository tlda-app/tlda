/* eslint-disable react-hooks/set-state-in-effect -- Each effect loads one published file named by the URL; its state resets are bounded by that input. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AssetRecordType, Tldraw, createShapeId, useValue, type Editor, type TLCamera } from 'tldraw'
import { LICENSE_KEY } from '../activeConfig'
import { INLINE_ASSETS } from '../inlineAssets'
import { FILES_BASE, fetchManifest } from '../pageSource'
import { PAGE_GAP } from '../layoutConstants'
import { readingFraction, readingPage, type ReadingEntry, type ReadingPage } from '../leanReading'
import { CLASSROOM_SHAPE_UTILS } from './classroomShapeUtils'
import { renderLeanSource } from './paperLeanSource'

// A published paper: one immutable snapshot of one paged document, read by a
// signed-out visitor. It makes no Classroom, course, sync or workspace request;
// everything it shows comes from the snapshot's own files.

interface PaperPage { file: string; width: number; height: number }
interface LoadedPage extends PaperPage { x: number; y: number; w: number; h: number; svg: string; reading: ReadingPage | null }
interface Paper { project: string; title: string; target: string; revision: string; pages: PaperPage[] }
interface HistoryState { paperCamera?: TLCamera; fromPaper?: boolean }

const params = () => new URLSearchParams(window.location.search)
const fileUrl = (path: string) => `${FILES_BASE}${path.split('/').map(encodeURIComponent).join('/')}`
const readerComponents = { PageMenu: null, MainMenu: null, SharePanel: null, CursorChatBubble: null, Toolbar: null, StylePanel: null, NavigationPanel: null, HelpMenu: null, ActionsMenu: null, QuickActions: null }

async function fetchText(path: string, signal?: AbortSignal) {
  const response = await fetch(fileUrl(path), { signal, redirect: 'error' })
  if (!response.ok) throw new Error(`The published file ${path} returned HTTP ${response.status}.`)
  return response.text()
}

export async function openPaper(): Promise<Paper> {
  const documents = await fetchManifest()
  const names = Object.keys(documents)
  if (names.length !== 1) throw new Error('This published paper does not name one document.')
  const record = documents[names[0]] as { title?: string; targets?: { texBase?: string }[]; sourceRevision?: string }
  const manifest = JSON.parse(await fetchText('document-manifest.json'))
  if (manifest?.view?.kind !== 'svg-pages' || !Array.isArray(manifest.pages)) throw new Error('This publication is not a paged paper.')
  return { project: names[0], title: record.title || names[0], target: record.targets?.[0]?.texBase || 'main',
    revision: record.sourceRevision || '', pages: manifest.pages.map(({ file, width, height }: PaperPage) => ({ file, width, height })) }
}

function svgDataUrl(svg: string) {
  const bytes = new TextEncoder().encode(svg)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return `data:image/svg+xml;base64,${btoa(binary)}`
}

export function PaperReader() {
  const [paper, setPaper] = useState<Paper | null>(null)
  const [error, setError] = useState('')
  const [lean, setLean] = useState(() => params().get('lean'))
  useEffect(() => { void openPaper().then(setPaper).catch(failure => setError((failure as Error).message)) }, [])
  useEffect(() => {
    const onPop = () => setLean(params().get('lean'))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const openLean = useCallback((page: LoadedPage, entry: ReadingEntry, camera: TLCamera) => {
    // Remember where the reader was on the paper's own history entry, then
    // give the Lean file its own entry so reload reopens it and Back returns.
    history.replaceState({ ...(history.state || {}), paperCamera: camera } satisfies HistoryState, '', window.location.href)
    const url = new URL(window.location.href)
    url.searchParams.set('lean', entry.path)
    url.searchParams.set('page', page.file)
    url.searchParams.set('line', String(entry.startLine))
    url.searchParams.set('label', entry.label)
    url.hash = ''
    history.pushState({ fromPaper: true } satisfies HistoryState, '', url)
    setLean(entry.path)
  }, [])
  return <main className="classroom-app paper-reader">
    <header className="classroom-toolbar">
      <strong>{paper?.title || 'Paper'}</strong>
      {paper && <a href={fileUrl(`${paper.target}.pdf`)} download>PDF</a>}
      {paper?.revision && <span title={`Published snapshot of revision ${paper.revision}`}>Snapshot {paper.revision.slice(0, 12)}</span>}
    </header>
    {error && <div role="alert" className="classroom-message">{error}</div>}
    {paper && !lean && <PaperPages paper={paper} onLean={openLean} />}
    {paper && lean && <PaperLean paper={paper} onBack={() => {
      // Opened from the paper: return to that entry and its position. Opened
      // directly (a shared or typed link): show the paper from its start.
      if ((history.state as HistoryState | null)?.fromPaper) { history.back(); return }
      const url = new URL(window.location.href)
      for (const key of ['lean', 'page', 'line', 'label']) url.searchParams.delete(key)
      history.replaceState({}, '', url)
      setLean(null)
    }} />}
  </main>
}

function PaperPages({ paper, onLean }: { paper: Paper; onLean: (page: LoadedPage, entry: ReadingEntry, camera: TLCamera) => void }) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const [pages, setPages] = useState<LoadedPage[]>([])
  const [progress, setProgress] = useState('Loading paper…')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!editor) return
    const abort = new AbortController()
    void (async () => {
      editor.updateInstanceState({ isReadonly: true })
      const width = Math.max(...paper.pages.map(page => page.width))
      let top = 16
      const loaded: LoadedPage[] = []
      for (const [index, page] of paper.pages.entries()) {
        const svg = await fetchText(page.file, abort.signal)
        abort.signal.throwIfAborted()
        const w = page.width, h = page.height
        const assetId = AssetRecordType.createId(`paper-page-${index}`)
        editor.store.put([{ id: assetId, typeName: 'asset', type: 'image', meta: {}, props: {
          name: page.file, src: svgDataUrl(svg), w, h, mimeType: 'image/svg+xml', isAnimated: false,
        } }])
        const id = createShapeId(`paper-page-${index}`)
        if (!editor.getShape(id)) editor.run(() => editor.createShape({ id, type: 'image', x: 16, y: top, isLocked: true, props: { assetId, w, h } }), { ignoreShapeLock: true })
        loaded.push({ ...page, x: 16, y: top, w, h, svg, reading: readingPage(paper.project, svg) })
        if (index === 0) {
          const restore = (history.state as HistoryState | null)?.paperCamera
          if (restore) editor.setCamera(restore)
          else editor.setCamera({ x: 0, y: 0, z: Math.max(0.1, Math.min(1.5, (editor.getViewportScreenBounds().w - 32) / (width + 32))) })
        }
        top += h + PAGE_GAP
        setProgress(`Loaded page ${index + 1} of ${paper.pages.length}`)
      }
      setPages(loaded)
      const restore = (history.state as HistoryState | null)?.paperCamera
      if (restore) editor.setCamera(restore)
      document.documentElement.dataset.paperReady = 'true'
    })().catch(failure => { if (!abort.signal.aborted) setError((failure as Error).message) })
    return () => { abort.abort(); delete document.documentElement.dataset.paperReady }
  }, [editor, paper])
  return <section className="classroom-reader" aria-label={paper.title}>
    <Tldraw shapeUtils={CLASSROOM_SHAPE_UTILS} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={readerComponents} forceMobile
      onMount={mounted => { setEditor(mounted); return () => setEditor(null) }} />
    {editor && <LeanCitations editor={editor} pages={pages} onLean={onLean} />}
    {!pages.length && !error && <div className="classroom-media-progress" role="status">{progress}</div>}
    {error && <div className="classroom-message" role="alert">{error}</div>}
  </section>
}

// One link per cited passage, at the passage's place on its page. Positions
// follow the camera, so they stay on the passage while the reader pans.
function LeanCitations({ editor, pages, onLean }: { editor: Editor; pages: LoadedPage[]; onLean: (page: LoadedPage, entry: ReadingEntry, camera: TLCamera) => void }) {
  // Read so the links re-render when the camera moves.
  useValue('paper camera', () => editor.getCamera(), [editor])
  const points = useMemo(() => pages.flatMap(page => {
    if (!page.reading) return []
    const root = new DOMParser().parseFromString(page.svg, 'image/svg+xml').documentElement as unknown as SVGSVGElement
    return page.reading.entries.flatMap((entry, index) => {
      const fraction = readingFraction(root, entry)
      return fraction === null ? [] : [{ page, entry, key: `${page.file}#${index}`, x: page.x + page.w, y: page.y + fraction * page.h }]
    })
  }), [pages])
  return <div className="paper-lean-citations" aria-label="Lean citations">{points.map(point => {
    const at = editor.pageToViewport({ x: point.x, y: point.y })
    return <a key={point.key} className="paper-lean-citation" href={`?lean=${encodeURIComponent(point.entry.path)}&line=${point.entry.startLine}`}
      style={{ left: at.x + 4, top: at.y - 10 }} data-label={point.entry.label}
      title={`${point.entry.path}, lines ${point.entry.startLine}–${point.entry.endLine}`}
      onClick={event => { event.preventDefault(); onLean(point.page, point.entry, editor.getCamera()) }}>
      Lean {point.entry.label}
    </a>
  })}</div>
}

function PaperLean({ paper, onBack }: { paper: Paper; onBack: () => void }) {
  const [view, setView] = useState<{ entry: ReadingEntry; text: string } | null>(null)
  const [error, setError] = useState('')
  const target = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const abort = new AbortController()
    setView(null); setError('')
    void (async () => {
      const path = params().get('lean') || ''
      const line = Number(params().get('line'))
      const label = params().get('label')
      const pageFile = params().get('page')
      const pages = pageFile ? paper.pages.filter(page => page.file === pageFile) : paper.pages
      let entry: ReadingEntry | undefined
      for (const page of pages) {
        const reading = readingPage(paper.project, await fetchText(page.file, abort.signal))
        entry = reading?.entries.find(candidate => candidate.path === path && candidate.startLine === line && (!label || candidate.label === label))
        if (entry) break
      }
      if (!entry) throw new Error(`This paper does not cite ${path} at line ${line}.`)
      const text = await fetchText(`source/${entry.path}`, abort.signal)
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
      const actual = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
      if (actual !== entry.sha256) throw new Error(`The published ${entry.path} has SHA-256 ${actual}, but the paper cites ${entry.sha256}; it is not shown.`)
      setView({ entry, text })
    })().catch(failure => { if (!abort.signal.aborted) setError((failure as Error).message) })
    return () => abort.abort()
  }, [paper])
  useEffect(() => {
    if (!view) return
    target.current?.querySelector('[data-cited="start"]')?.scrollIntoView({ block: 'center' })
    document.documentElement.dataset.leanReady = 'true'
    return () => { delete document.documentElement.dataset.leanReady }
  }, [view])
  return <section className="paper-lean" aria-label="Lean source">
    <div className="paper-lean-bar">
      <button type="button" onClick={onBack}>Back to paper</button>
      {view && <span><code>{view.entry.path}</code>, lines {view.entry.startLine}–{view.entry.endLine} · cited by {view.entry.label} {view.entry.part}</span>}
      {view && <span className="paper-lean-pin" title={`SHA-256 ${view.entry.sha256}`}>Source as published at {paper.revision.slice(0, 12)}</span>}
    </div>
    {error && <div role="alert" className="classroom-message">{error}</div>}
    {view && <div ref={target} className="paper-lean-source">{renderLeanSource(view.text, view.entry.startLine, view.entry.endLine)}</div>}
  </section>
}
