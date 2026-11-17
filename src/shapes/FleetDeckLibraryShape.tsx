import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  stopEventPropagation,
  useEditor,
  type TLBaseShape,
} from 'tldraw'
import {
  parseDeckOutline,
  type DeckOutlineSectionNode,
  type DeckOutlineSlideNode,
} from '../../shared/deck-outline.mjs'
import {
  copyToClipboardAndVimRegister,
  extractSlideCopyItems,
  formatProvenanceAttr,
  stampCopiedDeckMaterial,
  type CopyableDeckKind,
  type SlideCopyableBlock,
  type SlideCopyableNote,
} from '../deckLibraryCopy'
import { extractQmdMacros, renderOutlineRichHtml, type KatexMacroMap } from '../deckOutlineRichText'
import {
  deckPagePath,
  deckSlideHref,
  fetchDeckSource,
  listDeckProjects,
  type DeckProjectSummary,
} from '../deckOutlineSources'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { fetchShadowVersions, fetchSourceRevisions, type ShadowVersion } from '../historyStore'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { htmlSourceLineAnchorAtCanvasPoint, htmlSourceLineCanvasPosition } from '../htmlSourceAnchors'
import { getActiveMacros } from '../katexMacros'
import { ProjectContext } from '../PanelContext'
import { subscribePref } from '../preferences'
import { readabilityStyleVars } from '../readabilityProfile'
import { frameSrc, placeElement, sectionAddress, type Address } from '../slideFramePlace'
import { readDeckDimensions } from '../../shared/reveal-dimensions.mjs'
import { onBuildProgressSignal } from '../useYjsSync'
import { getMainEditor } from '../wm/editor-host-bridge'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { isTwoMarginLayoutShape } from './fleet-layout-plan'
import './fleet-chat.css'
import './fleet-deck-library.css'

export type DeckLibraryLayout = 'tiles' | 'stream'
type SlideScopeFilter = 'library' | 'all'

export interface FleetDeckLibraryShapeProps {
  w: number
  h: number
  userId: string
  deviceId: string
  sourceProject?: string
  sourceRevision?: string
  layout?: string
  showNotes?: boolean
  query?: string
}

declare module 'tldraw' {
  export interface TLGlobalShapePropsMap {
    'fleet-deck-library': FleetDeckLibraryShapeProps
  }
}

export type FleetDeckLibraryShape = TLBaseShape<'fleet-deck-library', FleetDeckLibraryShapeProps>

interface CachedDeckHtmlInfo {
  ok: boolean
  width: number
  height: number
  slidesById: Map<string, { at: Address; library: boolean; html: string }>
}

const deckHtmlInfoCache = new Map<string, Promise<CachedDeckHtmlInfo>>()

function clearDeckHtmlCacheForProject(projectName: string) {
  for (const key of Array.from(deckHtmlInfoCache.keys())) {
    if (key.includes(`/docs/${encodeURIComponent(projectName)}/`)) {
      deckHtmlInfoCache.delete(key)
    }
  }
}

function loadDeckHtmlInfo(deckHtmlPath: string): Promise<CachedDeckHtmlInfo> {
  const fetchUrl = `${deckHtmlPath}${deckHtmlPath.includes('?') ? '&' : '?'}_tldaLibrary=1`
  const cached = deckHtmlInfoCache.get(fetchUrl)
  if (cached) return cached
  const promise = (async (): Promise<CachedDeckHtmlInfo> => {
    try {
      const res = await fetch(fetchUrl, { credentials: 'same-origin' })
      if (!res.ok) {
        return { ok: false, width: 960, height: 700, slidesById: new Map() }
      }
      const html = await res.text()
      const doc = new DOMParser().parseFromString(html, 'text/html')
      if (!doc.querySelector('.reveal .slides')) {
        return { ok: false, width: 960, height: 700, slidesById: new Map() }
      }
      const { width, height } = readDeckDimensions(html)
      const slidesById = new Map<string, { at: Address; library: boolean; html: string }>()
      for (const sec of Array.from(doc.querySelectorAll('.reveal .slides section[id]'))) {
        const id = sec.getAttribute('id')
        if (!id) continue
        const parentSec = sec.parentElement?.closest('section')
        const isLib =
          sec.classList.contains('library') ||
          Boolean(
            parentSec &&
              Array.from(parentSec.children).some(
                c => c.tagName === 'SECTION' && c.classList.contains('level1') && c.classList.contains('library'),
              ),
          )
        const el = placeElement(doc, { kind: 'slide', slideId: id }) || sec
        const at = sectionAddress(doc, el, isLib)
        if (at) {
          slidesById.set(id, { at, library: isLib, html: el.outerHTML })
        }
      }
      return { ok: true, width, height, slidesById }
    } catch {
      return { ok: false, width: 960, height: 700, slidesById: new Map() }
    }
  })()
  deckHtmlInfoCache.set(fetchUrl, promise)
  return promise
}

function UniversalCopyButton({
  title,
  onCopy,
  className = '',
}: {
  title: string
  onCopy: () => void
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  const handleClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    e.preventDefault()
    onCopy()
    setCopied(true)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setCopied(false)
    }, 1200)
  }

  return (
    <button
      type="button"
      className={`fleet-deck-copy-btn${copied ? ' is-copied' : ''}${className ? ` ${className}` : ''}`}
      title={copied ? 'Copied' : title}
      aria-label={copied ? 'Copied' : title}
      onPointerDown={stopEventPropagation}
      onClick={handleClick}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path
            d="M3.2 8.4l3.1 3.1 6.5-6.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <rect
            x="5.2"
            y="5.2"
            width="8.2"
            height="8.2"
            rx="1.3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M3.8 10.6H3.2A1.3 1.3 0 0 1 1.9 9.3V3.2A1.3 1.3 0 0 1 3.2 1.9h6.1a1.3 1.3 0 0 1 1.3 1.3v.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      )}
    </button>
  )
}

interface MeasuredBlockBox {
  block: SlideCopyableBlock
  leftPct: number
  topPct: number
  widthPct: number
  heightPct: number
}

function measureSlideCopyBoxes(
  iframe: HTMLIFrameElement,
  slideId: string,
  blocks: SlideCopyableBlock[],
): MeasuredBlockBox[] {
  let doc: Document | null = null
  try {
    doc = iframe.contentDocument
  } catch {
    doc = null
  }
  if (!doc) return []
  const winW = iframe.clientWidth || doc.documentElement.clientWidth || 960
  const winH = iframe.clientHeight || doc.documentElement.clientHeight || 700
  if (winW <= 0 || winH <= 0) return []

  const section =
    (slideId ? doc.getElementById(slideId) : null) ||
    doc.querySelector('.reveal .slides section.present:not(.stack)') ||
    doc.querySelector('.reveal .slides section.present')
  if (!section) return []

  const stamped = Array.from(section.querySelectorAll<HTMLElement>('[data-source-line]'))
    .map(el => ({
      el,
      line: Number(el.getAttribute('data-source-line') || 0),
    }))
    .filter(item => item.line > 0)

  const measured: MeasuredBlockBox[] = []
  for (const block of blocks) {
    const matchingEls = stamped
      .filter(s => s.line >= block.sourceLine && s.line <= block.endLine)
      .map(s => {
        if (block.kind === 'figure') {
          return (s.el.closest('figure, .cell-output-display, .quarto-figure') as HTMLElement) || s.el
        }
        if (block.kind === 'table') {
          return (s.el.closest('table, .cell-output-display') as HTMLElement) || s.el
        }
        return s.el
      })

    let minLeft = Infinity
    let minTop = Infinity
    let maxRight = -Infinity
    let maxBottom = -Infinity
    for (const el of matchingEls) {
      const r = el.getBoundingClientRect()
      if (r.width < 4 || r.height < 4) continue
      if (r.left < minLeft) minLeft = r.left
      if (r.top < minTop) minTop = r.top
      if (r.right > maxRight) maxRight = r.right
      if (r.bottom > maxBottom) maxBottom = r.bottom
    }
    if (!Number.isFinite(minLeft) || maxRight <= minLeft || maxBottom <= minTop) continue

    const padX = 4
    const padY = 2
    const left = Math.max(0, minLeft - padX)
    const top = Math.max(0, minTop - padY)
    const right = Math.min(winW, maxRight + padX)
    const bottom = Math.min(winH, maxBottom + padY)
    measured.push({
      block,
      leftPct: (left / winW) * 100,
      topPct: (top / winH) * 100,
      widthPct: ((right - left) / winW) * 100,
      heightPct: ((bottom - top) / winH) * 100,
    })
  }
  return measured
}

function DeckLibrarySlidePreviewBox({
  slide,
  deckHtmlPath,
  buildEpoch,
  wholeSlideRaw,
  blocks,
  onCopyMaterial,
  renderRich,
}: {
  slide: DeckOutlineSlideNode
  deckHtmlPath: string
  buildEpoch: number
  wholeSlideRaw: string
  blocks: SlideCopyableBlock[]
  onCopyMaterial: (rawText: string, kind: CopyableDeckKind, slideIdHint?: string) => void
  renderRich: (text: string) => string
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [boxWidth, setBoxWidth] = useState(240)
  const [resolved, setResolved] = useState<{
    loading: boolean
    src: string | null
    html: string
    authoredW: number
    authoredH: number
  }>({ loading: true, src: null, html: '', authoredW: 960, authoredH: 700 })
  const [measuredBoxes, setMeasuredBoxes] = useState<MeasuredBlockBox[]>([])

  useEffect(() => {
    const el = boxRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      if (el.clientWidth > 0) setBoxWidth(el.clientWidth)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (!deckHtmlPath) {
      setResolved({ loading: false, src: null, html: '', authoredW: 960, authoredH: 700 })
      return
    }
    let cancelled = false
    setResolved(prev => ({ ...prev, loading: true }))
    void loadDeckHtmlInfo(deckHtmlPath).then(info => {
      if (cancelled) return
      const hit = info.slidesById.get(slide.id)
      if (!info.ok || !hit) {
        setResolved({ loading: false, src: null, html: '', authoredW: info.width, authoredH: info.height })
        return
      }
      setResolved({
        loading: false,
        src: frameSrc(deckHtmlPath, hit.at, hit.library || slide.library),
        html: hit.html,
        authoredW: info.width,
        authoredH: info.height,
      })
    })
    return () => {
      cancelled = true
    }
  }, [deckHtmlPath, slide.id, slide.library, buildEpoch])

  const refreshZones = useCallback(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    // Reveal displays all fragments on static slides or at step 0; ensure fragments inside
    // library preview tiles are visible so figures/bullets inside fragments can be inspected & copied.
    try {
      const doc = iframe.contentDocument
      doc?.querySelectorAll('.reveal .slides section.present .fragment:not(.visible)').forEach(frag => {
        frag.classList.add('visible')
      })
    } catch {
      // Ignore cross-origin or unready document.
    }
    setMeasuredBoxes(measureSlideCopyBoxes(iframe, slide.id, blocks))
  }, [slide.id, blocks])

  useEffect(() => {
    if (!resolved.src) {
      setMeasuredBoxes([])
      return
    }
    const onMessage = (ev: MessageEvent) => {
      if (ev.data?.type !== 'tlda-slide-ready' || ev.source !== iframeRef.current?.contentWindow) return
      window.setTimeout(refreshZones, 40)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [resolved.src, refreshZones])

  const scale = resolved.authoredW > 0 ? boxWidth / resolved.authoredW : 0.25

  return (
    <div
      ref={boxRef}
      className="fleet-deck-library-preview-box"
      style={{ aspectRatio: `${resolved.authoredW} / ${resolved.authoredH}` }}
    >
      {resolved.src ? (
        <>
          <iframe
            // Preserve unchanged previews, but reload changed rendered content even
            // when its address and QMD are unchanged (for example, computed output).
            key={resolved.html}
            ref={iframeRef}
            className="fleet-deck-library-slide-iframe"
            src={resolved.src}
            title={slide.title}
            tabIndex={-1}
            loading="lazy"
            onLoad={() => window.setTimeout(refreshZones, 80)}
            style={{
              width: `${resolved.authoredW}px`,
              height: `${resolved.authoredH}px`,
              transform: `scale(${scale})`,
            }}
          />
          <div className="fleet-deck-library-hit-layer">
            {measuredBoxes.map(item => (
              <div
                key={item.block.id}
                className={`fleet-deck-library-block-zone is-${item.block.kind}`}
                style={{
                  left: `${item.leftPct}%`,
                  top: `${item.topPct}%`,
                  width: `${item.widthPct}%`,
                  height: `${item.heightPct}%`,
                }}
              >
                {item.block.kind === 'bullet' && (
                  <div
                    className="fleet-deck-library-bullet-marker-hit"
                    title="Click bullet marker to copy bullet"
                    onPointerDown={stopEventPropagation}
                    onClick={e => {
                      e.stopPropagation()
                      onCopyMaterial(item.block.rawText, 'bullet')
                    }}
                  />
                )}
                <UniversalCopyButton
                  title={item.block.label}
                  onCopy={() => onCopyMaterial(item.block.rawText, item.block.kind)}
                />
              </div>
            ))}
          </div>
        </>
      ) : !resolved.loading ? (
        <div className="fleet-deck-library-fallback-card">
          <div
            className="fleet-deck-library-fallback-title"
            dangerouslySetInnerHTML={{ __html: renderRich(slide.title) }}
          />
          {blocks.map(block => (
            <div key={block.id} className="fleet-deck-library-fallback-item">
              {block.kind === 'bullet' ? (
                <span
                  className="fleet-deck-library-fallback-bullet"
                  title="Click bullet marker to copy bullet"
                  onClick={e => {
                    e.stopPropagation()
                    onCopyMaterial(block.rawText, 'bullet')
                  }}
                >
                  •
                </span>
              ) : (
                <span className="fleet-outline-preview-tag">{block.tag} </span>
              )}
              <span dangerouslySetInnerHTML={{ __html: renderRich(block.text) }} />
              <UniversalCopyButton
                title={block.label}
                onCopy={() => onCopyMaterial(block.rawText, block.kind)}
              />
            </div>
          ))}
        </div>
      ) : null}
      <div className="fleet-deck-library-slide-copy">
        <UniversalCopyButton
          title="Copy slide"
          onCopy={() => onCopyMaterial(wholeSlideRaw, 'slide', slide.id)}
        />
      </div>
    </div>
  )
}

function useFleetStyleVars(): CSSProperties {
  const [vars, setVars] = useState(() => readabilityStyleVars() as CSSProperties)
  useEffect(() => subscribePref(() => setVars(readabilityStyleVars() as CSSProperties)), [])
  return vars
}

function resolveOpenDeckSourceFile(mainEditor: any, fallbackFile?: string): string {
  if (fallbackFile && /\.qmd$/i.test(fallbackFile)) return fallbackFile.replace(/^\.\//, '')
  const shapes = mainEditor?.getCurrentPageShapes?.() || []
  for (const s of shapes) {
    if (s?.type === 'html-page' && typeof s.props?.source === 'string' && /\.qmd$/i.test(s.props.source)) {
      return s.props.source.replace(/^\.\//, '')
    }
  }
  for (const s of shapes) {
    if (s?.type === 'fleet-source-editor' && typeof s.props?.file === 'string' && /\.qmd$/i.test(s.props.file)) {
      return s.props.file.replace(/^\.\//, '')
    }
  }
  return fallbackFile ? fallbackFile.replace(/^\.\//, '') : ''
}

function jumpMainDeckToSourceLine(mainEditor: any, sourceFile: string, sourceLine: number) {
  if (!mainEditor || !sourceFile || !(sourceLine > 0)) return
  const shapes = (mainEditor.getCurrentPageShapes?.() || []).filter((s: any) => s?.type === 'html-page')
  const wanted = sourceFile.replace(/^\.\//, '')
  const pageShape =
    shapes.find((s: any) => String(s.props?.source || '').replace(/^\.\//, '') === wanted) || shapes[0]
  if (!pageShape) return
  const bounds = mainEditor.getShapePageBounds?.(pageShape.id)
  let positioned: ReturnType<typeof htmlSourceLineCanvasPosition> = null
  for (let offset = 0; offset <= 40; offset++) {
    const hit = htmlSourceLineCanvasPosition(pageShape, bounds, sourceLine + offset, wanted)
    if (hit?.anchored) {
      positioned = hit
      break
    }
  }
  if (!positioned?.anchored) return
  const camera = mainEditor.getCamera?.() || { x: 0, y: 0, z: 1 }
  const viewport = mainEditor.getViewportScreenBounds?.()
  const viewportH = Number(viewport?.h ?? viewport?.height ?? window.innerHeight)
  const viewportW = Number(viewport?.w ?? viewport?.width ?? window.innerWidth)
  const deck = pageShape.props?.url?.includes('_tldaDeck=1')
  const horizontalDeck = deck && !pageShape.props?.url?.includes('_tldaWriting=1')
  if (deck && positioned.slide) {
    htmlIframeElements.get(pageShape.id)?.contentWindow?.postMessage(
      { type: 'tlda-slide-goto', indexh: positioned.slide.indexh, indexv: positioned.slide.indexv },
      '*',
    )
  }
  mainEditor.setCamera?.(
    {
      x: horizontalDeck ? -positioned.canvasX + viewportW / (2 * camera.z) : camera.x,
      y:
        deck && positioned.slide
          ? -positioned.slide.canvasTop + 40 / camera.z
          : -positioned.canvasY + viewportH / (2 * camera.z),
      z: camera.z,
    },
    { animation: { duration: 0 } },
  )
}

function currentDeckSourceLineInViewport(mainEditor: any): number | null {
  if (!mainEditor) return null
  const vp = mainEditor.getViewportPageBounds?.()
  if (!vp) return null
  const cx = Number(vp.minX ?? vp.x ?? 0) + Number(vp.width ?? vp.w ?? 0) / 2
  const cy = Number(vp.minY ?? vp.y ?? 0) + Number(vp.height ?? vp.h ?? 0) / 2
  const shapes = (mainEditor.getCurrentPageShapes?.() || []).filter((s: any) => s?.type === 'html-page')
  for (const s of shapes) {
    const bounds = mainEditor.getShapePageBounds?.(s.id)
    const anchor = htmlSourceLineAnchorAtCanvasPoint(s, bounds, { x: cx, y: cy })
    if (anchor?.anchored && anchor.line) return anchor.line
  }
  return null
}

export function FleetDeckLibraryComponent({ shape }: { shape: FleetDeckLibraryShape }) {
  const editor = useEditor()
  const mainEditor = getMainEditor(editor) || editor
  const doc = useContext(ProjectContext)
  const styleVars = useFleetStyleVars()

  const hostProject = doc?.projectName || ''
  const selectedProject: string = typeof shape.props.sourceProject === 'string' ? shape.props.sourceProject : ''
  const selectedRevision: string = typeof shape.props.sourceRevision === 'string' ? shape.props.sourceRevision : ''
  const layout: DeckLibraryLayout = shape.props.layout === 'stream' ? 'stream' : 'tiles'
  const showNotes: boolean = shape.props.showNotes !== false
  const persistedQuery: string = typeof shape.props.query === 'string' ? shape.props.query : ''

  const [searchInput, setSearchInput] = useState(persistedQuery)
  useEffect(() => {
    setSearchInput(persistedQuery)
  }, [persistedQuery])

  const updateLibraryProps = useCallback(
    (patch: Partial<FleetDeckLibraryShapeProps>) => {
      editor.updateShape<FleetDeckLibraryShape>({
        id: shape.id,
        type: 'fleet-deck-library',
        props: { ...shape.props, ...patch },
      })
    },
    [editor, shape],
  )

  const effectiveProject = selectedProject || hostProject
  const isExternalOrHistorical = Boolean(selectedProject && selectedProject !== hostProject) || Boolean(selectedRevision)
  const [scopeFilter, setScopeFilter] = useState<SlideScopeFilter>(() =>
    isExternalOrHistorical ? 'all' : 'library',
  )
  useEffect(() => {
    setScopeFilter(isExternalOrHistorical ? 'all' : 'library')
  }, [isExternalOrHistorical])

  const [deckProjects, setDeckProjects] = useState<DeckProjectSummary[]>([])
  const [shadowBuilds, setShadowBuilds] = useState<ShadowVersion[]>([])
  const [sourceRevs, setSourceRevs] = useState<ShadowVersion[]>([])
  const [sourceSnapshot, setSourceSnapshot] = useState<{
    source: string
    revision: string
    file: string
    loading: boolean
    error: string | null
  }>({ source: '', revision: '', file: '', loading: true, error: null })
  const loadedSourceScope = useRef('')
  const [buildEpoch, setBuildEpoch] = useState(0)

  useEffect(() => {
    const ctrl = new AbortController()
    void listDeckProjects(ctrl.signal)
      .then(list => setDeckProjects(list))
      .catch(() => setDeckProjects([]))
    return () => ctrl.abort()
  }, [])

  useEffect(() => {
    if (!effectiveProject) return
    let cancelled = false
    void fetchShadowVersions(effectiveProject, 40).then(v => {
      if (!cancelled) setShadowBuilds(v)
    })
    void fetchSourceRevisions(effectiveProject, 40)
      .then(v => {
        if (!cancelled) setSourceRevs(v)
      })
      .catch(() => {
        if (!cancelled) setSourceRevs([])
      })
    return () => {
      cancelled = true
    }
  }, [effectiveProject, buildEpoch])

  // Refresh live deck source and clear cached HTML addresses whenever a build completes.
  useEffect(() => {
    return onBuildProgressSignal(signal => {
      if (signal.phase === 'done' || signal.phase === 'hot') {
        if (hostProject) clearDeckHtmlCacheForProject(hostProject)
        setBuildEpoch(n => n + 1)
      }
    })
  }, [hostProject])

  const hostDeckFile = useMemo(
    () => resolveOpenDeckSourceFile(mainEditor),
    [mainEditor, hostProject, buildEpoch],
  )

  useEffect(() => {
    if (!effectiveProject) {
      setSourceSnapshot({ source: '', revision: '', file: '', loading: false, error: 'No open project' })
      return
    }
    const ctrl = new AbortController()
    let retry: number | undefined
    let retryDelay = 2000
    const load = async () => {
      if (ctrl.signal.aborted) return
      try {
        let targetFile = ''
        if (effectiveProject === hostProject && hostDeckFile) {
          targetFile = hostDeckFile
        } else {
          const summary = deckProjects.find(p => p.name === effectiveProject)
          if (summary?.mainFile) {
            targetFile = summary.mainFile
          } else if (hostDeckFile) {
            targetFile = hostDeckFile
          }
        }
        if (!targetFile) {
          setSourceSnapshot({
            source: '',
            revision: '',
            file: '',
            loading: false,
            error: 'Open a .qmd slide deck or choose a deck above.',
          })
          return
        }
        const scope = JSON.stringify([effectiveProject, targetFile, selectedRevision])
        // A refresh of the loaded source keeps its preview frames mounted.
        // Initial loads and project/file/revision switches retain the loader.
        setSourceSnapshot(prev => ({
          ...prev,
          loading: !prev.file || loadedSourceScope.current !== scope,
          error: null,
        }))
        const snap = await fetchDeckSource(
          effectiveProject,
          targetFile,
          selectedRevision || null,
          ctrl.signal,
        )
        if (ctrl.signal.aborted) return
        loadedSourceScope.current = scope
        setSourceSnapshot({
          source: snap.source,
          revision: snap.revision,
          file: targetFile,
          loading: false,
          error: null,
        })
      } catch (err: unknown) {
        if (ctrl.signal.aborted) return
        setSourceSnapshot({
          source: '',
          revision: '',
          file: '',
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        })
        // A transient source failure must recover even when no build follows it.
        // Keep the error visible between reads, and cap the retry rate during an outage.
        retry = window.setTimeout(() => { void load() }, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 30000)
      }
    }
    void load()
    return () => {
      ctrl.abort()
      if (retry !== undefined) window.clearTimeout(retry)
    }
  }, [effectiveProject, hostProject, hostDeckFile, deckProjects, selectedRevision, buildEpoch])

  const projectMacros = useProjectPreambleMacros(effectiveProject)
  const macros = useMemo<KatexMacroMap>(() => {
    const active = (getActiveMacros?.() || {}) as Record<string, string>
    return {
      ...active,
      ...projectMacros,
      ...extractQmdMacros(sourceSnapshot.source),
    }
  }, [projectMacros, sourceSnapshot.source])

  const trimmedQuery = searchInput.trim()
  const renderRich = useCallback(
    (text: string) => renderOutlineRichHtml(text, macros, trimmedQuery),
    [macros, trimmedQuery],
  )

  const outline = useMemo(
    () => parseDeckOutline({ source: sourceSnapshot.source, sourceFile: sourceSnapshot.file }),
    [sourceSnapshot.source, sourceSnapshot.file],
  )

  const orderedEntries = useMemo(() => {
    const items: Array<
      | { type: 'section'; section: DeckOutlineSectionNode; library: boolean }
      | { type: 'slide'; slide: DeckOutlineSlideNode; copyData: ReturnType<typeof extractSlideCopyItems> }
    > = []
    const pushSlide = (slide: DeckOutlineSlideNode) => {
      items.push({
        type: 'slide',
        slide,
        copyData: extractSlideCopyItems(sourceSnapshot.source, slide),
      })
    }

    for (const slide of outline.orphanSlides) pushSlide(slide)
    for (const sec of outline.sections) {
      items.push({ type: 'section', section: sec, library: false })
      for (const slide of sec.slides) pushSlide(slide)
    }
    if (outline.library.length > 0) {
      for (const entry of outline.library) {
        if (entry.kind === 'section') {
          items.push({ type: 'section', section: entry, library: true })
          for (const slide of entry.slides) pushSlide(slide)
        } else {
          pushSlide(entry)
        }
      }
    }
    return items
  }, [outline, sourceSnapshot.source])

  const effectiveScope: SlideScopeFilter =
    layout === 'stream' ? 'all' : scopeFilter

  const matchesQuery = useCallback(
    (slide: DeckOutlineSlideNode, notes: SlideCopyableNote[]) => {
      if (!trimmedQuery) return true
      const needle = trimmedQuery.toLowerCase()
      if (slide.title.toLowerCase().includes(needle)) return true
      if (slide.rawSource?.toLowerCase().includes(needle)) return true
      for (const n of notes) {
        if (n.text.toLowerCase().includes(needle)) return true
        if (n.version?.toLowerCase().includes(needle)) return true
        if (n.source?.toLowerCase().includes(needle)) return true
      }
      return false
    },
    [trimmedQuery],
  )

  const visibleEntries = useMemo(() => {
    const filteredSlides = new Set<string>()
    for (const item of orderedEntries) {
      if (item.type !== 'slide') continue
      if (effectiveScope === 'library' && !item.slide.library) continue
      if (!matchesQuery(item.slide, item.copyData.notes)) continue
      filteredSlides.add(`${item.slide.id}:${item.slide.sourceLine}`)
    }
    return orderedEntries.filter(item => {
      if (item.type === 'slide') {
        return filteredSlides.has(`${item.slide.id}:${item.slide.sourceLine}`)
      }
      if (effectiveScope === 'library' && !item.library) return false
      return item.section.slides.some(s => filteredSlides.has(`${s.id}:${s.sourceLine}`))
    })
  }, [orderedEntries, effectiveScope, matchesQuery])

  const visibleSlides = useMemo(
    () =>
      visibleEntries.filter(
        (e): e is Extract<(typeof visibleEntries)[number], { type: 'slide' }> => e.type === 'slide',
      ),
    [visibleEntries],
  )

  const deckHtmlPath = useMemo(() => {
    if (!effectiveProject || !sourceSnapshot.file) return ''
    if (selectedRevision && !selectedRevision.startsWith('build-')) {
      // Raw git revision without a recorded shadow build uses the rich-text fallback card,
      // unless a shadow build matches the same 7-char prefix.
      const matchingShadow = shadowBuilds.find(
        b => b.hash.slice(0, 7) === selectedRevision.slice(0, 7),
      )
      if (!matchingShadow) return ''
      const href = deckSlideHref(
        effectiveProject,
        sourceSnapshot.file,
        'top',
        `build-${matchingShadow.hash}`,
      )
      return href.split('#')[0]
    }
    const href = deckSlideHref(effectiveProject, sourceSnapshot.file, 'top', selectedRevision || null)
    return href.split('#')[0]
  }, [effectiveProject, sourceSnapshot.file, selectedRevision, shadowBuilds])

  const provAttr = useMemo(
    () =>
      formatProvenanceAttr(
        effectiveProject,
        hostProject,
        selectedRevision || sourceSnapshot.revision,
      ),
    [effectiveProject, hostProject, selectedRevision, sourceSnapshot.revision],
  )

  const handleCopyMaterial = useCallback(
    (rawText: string, kind: CopyableDeckKind, slideIdHint?: string) => {
      const stamped = stampCopiedDeckMaterial(rawText, kind, provAttr, slideIdHint)
      void copyToClipboardAndVimRegister(stamped)
    },
    [provAttr],
  )

  // Stream layout state: topmost visible slide in left notes stream drives the single pinned right preview.
  const streamLeftRef = useRef<HTMLDivElement>(null)
  const [activeStreamKey, setActiveStreamKey] = useState<string>('')

  useEffect(() => {
    if (!visibleSlides.length) {
      setActiveStreamKey('')
      return
    }
    const exists = visibleSlides.some(
      s => `${s.slide.id}:${s.slide.sourceLine}` === activeStreamKey,
    )
    if (!exists) {
      const first = visibleSlides[0].slide
      setActiveStreamKey(`${first.id}:${first.sourceLine}`)
    }
  }, [visibleSlides, activeStreamKey])

  const handleStreamScroll = () => {
    const container = streamLeftRef.current
    if (!container) return
    const cRect = container.getBoundingClientRect()
    const threshold = cRect.top + 56
    const bars = Array.from(container.querySelectorAll<HTMLElement>('[data-stream-slide-key]'))
    if (!bars.length) return
    let chosen = bars[0]
    for (const bar of bars) {
      if (bar.getBoundingClientRect().top <= threshold) {
        chosen = bar
      } else {
        break
      }
    }
    const key = chosen.dataset.streamSlideKey || ''
    if (key && key !== activeStreamKey) setActiveStreamKey(key)
  }

  const syncStreamToCurrentDeckSlide = () => {
    const line = currentDeckSourceLineInViewport(mainEditor)
    if (!line || !visibleSlides.length) return
    const target =
      visibleSlides.find(s => line >= s.slide.sourceLine && line <= s.slide.endLine) ||
      visibleSlides.reduce((best, cur) =>
        Math.abs(cur.slide.sourceLine - line) < Math.abs(best.slide.sourceLine - line) ? cur : best,
      )
    const key = `${target.slide.id}:${target.slide.sourceLine}`
    setActiveStreamKey(key)
    const bar = streamLeftRef.current?.querySelector<HTMLElement>(
      `[data-stream-slide-key="${CSS.escape(key)}"]`,
    )
    bar?.scrollIntoView({ block: 'start' })
  }

  const activeStreamSlideEntry = useMemo(
    () =>
      visibleSlides.find(s => `${s.slide.id}:${s.slide.sourceLine}` === activeStreamKey) ||
      visibleSlides[0] ||
      null,
    [visibleSlides, activeStreamKey],
  )

  return (
    <div
      className="fleet-shape fleet-deck-library"
      data-fleet-layout={isTwoMarginLayoutShape(shape) ? 'both-margins' : undefined}
      style={{ width: shape.props.w, height: shape.props.h, ...styleVars }}
      onPointerDown={stopEventPropagation}
      onPointerMove={stopEventPropagation}
      onWheel={stopEventPropagation}
      onKeyDown={e => stopEventPropagation(e)}
    >
      <FleetPanelButtonGroup editor={editor} shape={shape} />

      <div className="fleet-deck-library-toolbar">
        <select
          className="fleet-deck-library-select"
          aria-label="Library deck source"
          value={selectedProject}
          onChange={e =>
            updateLibraryProps({
              sourceProject: e.currentTarget.value,
              sourceRevision: '',
            })
          }
          title="Choose current deck or another deck project"
        >
          <option value="">
            Current deck{hostDeckFile ? ` (${deckPagePath(hostDeckFile).replace(/\.html$/i, '')})` : ''}
          </option>
          {deckProjects
            .filter(p => p.name !== hostProject)
            .map(p => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
        </select>

        {(shadowBuilds.length > 0 || sourceRevs.length > 0) && (
          <select
            className="fleet-deck-library-select"
            aria-label="Library revision"
            value={selectedRevision}
            onChange={e => updateLibraryProps({ sourceRevision: e.currentTarget.value })}
            title="Choose live source, a recorded build, or a past source revision"
          >
            <option value="">Live head</option>
            {shadowBuilds.length > 0 && (
              <optgroup label="Recorded builds">
                {shadowBuilds.map(b => (
                  <option key={`build-${b.hash}`} value={`build-${b.hash}`}>
                    build @{b.hash.slice(0, 7)}
                  </option>
                ))}
              </optgroup>
            )}
            {sourceRevs.length > 0 && (
              <optgroup label="Source revisions">
                {sourceRevs.map(r => (
                  <option key={r.hash} value={r.hash}>
                    rev @{r.hash.slice(0, 7)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        )}

        {layout === 'tiles' && (
          <div className="fleet-deck-library-seg" role="group" aria-label="Slide scope">
            {(['library', 'all'] as const).map(sc => (
              <button
                key={sc}
                type="button"
                className={`fleet-deck-library-seg-btn${scopeFilter === sc ? ' is-active' : ''}`}
                aria-pressed={scopeFilter === sc}
                onClick={() => setScopeFilter(sc)}
              >
                {sc === 'library' ? `.library (${outline.librarySlides.length})` : 'All'}
              </button>
            ))}
          </div>
        )}

        <div className="fleet-deck-library-seg" role="tablist" aria-label="Library layout">
          {(['tiles', 'stream'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={layout === mode}
              className={`fleet-deck-library-seg-btn${layout === mode ? ' is-active' : ''}`}
              onClick={() => updateLibraryProps({ layout: mode })}
            >
              {mode === 'tiles' ? 'Tiles' : 'Stream'}
            </button>
          ))}
        </div>

        {layout === 'stream' && effectiveProject === hostProject && !selectedRevision && (
          <button
            type="button"
            className="fleet-deck-library-sync-btn"
            title="Scroll notes stream to the deck's current slide"
            onClick={syncStreamToCurrentDeckSlide}
          >
            ↳ Sync
          </button>
        )}

        {layout === 'tiles' && (
          <label className="fleet-deck-library-notes-check" title="Show fixed-height scrolling speaker notes under each slide tile">
            <input
              type="checkbox"
              checked={showNotes}
              onChange={e => updateLibraryProps({ showNotes: e.currentTarget.checked })}
            />
            <span>Notes</span>
          </label>
        )}

        <div className="fleet-deck-library-search-wrap">
          <input
            type="search"
            className="fleet-deck-library-search"
            aria-label="Search notes and slides"
            placeholder="Search notes & slides…"
            value={searchInput}
            onChange={e => {
              const val = e.currentTarget.value
              setSearchInput(val)
              updateLibraryProps({ query: val })
            }}
          />
          {searchInput && (
            <button
              type="button"
              className="fleet-deck-library-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearchInput('')
                updateLibraryProps({ query: '' })
              }}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div className="fleet-deck-library-body">
        {sourceSnapshot.loading ? (
          <div className="fleet-deck-library-empty">Loading library…</div>
        ) : sourceSnapshot.error ? (
          <div className="fleet-deck-library-empty">{sourceSnapshot.error}</div>
        ) : visibleSlides.length === 0 ? (
          <div className="fleet-deck-library-empty">
            {trimmedQuery
              ? `No slides or speaker notes match “${trimmedQuery}”.`
              : effectiveScope === 'library'
                ? 'No parked slides in this library yet.'
                : 'No slides in this view yet.'}
          </div>
        ) : layout === 'tiles' ? (
          <div className="fleet-deck-library-tiles">
            {visibleSlides.map(({ slide, copyData }) => {
              const shownNotes = trimmedQuery
                ? copyData.notes.filter(
                    n =>
                      n.text.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                      n.version?.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                      n.source?.toLowerCase().includes(trimmedQuery.toLowerCase()),
                  )
                : copyData.notes
              const notesToDisplay = shownNotes.length > 0 ? shownNotes : copyData.notes
              return (
                <article
                  key={`${slide.id}:${slide.sourceLine}`}
                  className="fleet-deck-library-tile"
                >
                  <header className="fleet-deck-library-tile-head">
                    <span
                      className="fleet-deck-library-tile-title"
                      title={
                        !slide.library && effectiveProject === hostProject && !selectedRevision
                          ? `${slide.title} — click to jump in deck`
                          : slide.title
                      }
                      onClick={() => {
                        if (!slide.library && effectiveProject === hostProject && !selectedRevision) {
                          jumpMainDeckToSourceLine(mainEditor, sourceSnapshot.file, slide.sourceLine)
                        }
                      }}
                      dangerouslySetInnerHTML={{ __html: renderRich(slide.title) }}
                    />
                    <span
                      className={`fleet-deck-library-badge${slide.library ? '' : ' is-placed'}`}
                    >
                      {slide.library ? '.library' : 'deck'}
                    </span>
                    <UniversalCopyButton
                      title="Copy slide"
                      onCopy={() => handleCopyMaterial(copyData.wholeSlideRaw, 'slide', slide.id)}
                    />
                  </header>

                  <DeckLibrarySlidePreviewBox
                    slide={slide}
                    deckHtmlPath={deckHtmlPath}
                    buildEpoch={buildEpoch}
                    wholeSlideRaw={copyData.wholeSlideRaw}
                    blocks={copyData.blocks}
                    onCopyMaterial={handleCopyMaterial}
                    renderRich={renderRich}
                  />

                  {showNotes && (
                    <div className="fleet-deck-library-tile-notes">
                      {notesToDisplay.length === 0 ? (
                        <span className="fleet-deck-library-tile-notes-empty">No speaker notes</span>
                      ) : (
                        notesToDisplay.map(note => (
                          <div
                            key={note.id}
                            className={`fleet-deck-library-note-card${note.kind === 'discussion' ? ' is-discussion' : ''}`}
                          >
                            {(note.version || note.source || note.kind === 'discussion') && (
                              <div className="fleet-deck-library-note-meta">
                                {note.version && (
                                  <span className="fleet-deck-library-version-tag">
                                    v:{note.version}
                                  </span>
                                )}
                                {note.source && (
                                  <span className="fleet-deck-library-version-tag">
                                    {note.source}
                                  </span>
                                )}
                                {!note.version && !note.source && (
                                  <span className="fleet-deck-library-version-tag">discussion</span>
                                )}
                              </div>
                            )}
                            <div
                              className="fleet-deck-library-note-text"
                              dangerouslySetInnerHTML={{ __html: renderRich(note.text) }}
                            />
                            <UniversalCopyButton
                              title={
                                note.kind === 'discussion' ? 'Copy discussion note' : 'Copy note'
                              }
                              onCopy={() => handleCopyMaterial(note.rawText, note.kind)}
                            />
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        ) : (
          <div className="fleet-deck-library-stream">
            <div
              ref={streamLeftRef}
              className="fleet-deck-library-stream-left"
              onScroll={handleStreamScroll}
            >
              {visibleEntries.map(entry => {
                if (entry.type === 'section') {
                  return (
                    <div
                      key={`sec:${entry.section.id}:${entry.section.sourceLine}`}
                      className={`fleet-deck-library-stream-secbar${entry.library ? ' is-library' : ''}`}
                      dangerouslySetInnerHTML={{ __html: renderRich(entry.section.title) }}
                    />
                  )
                }
                const { slide, copyData } = entry
                const key = `${slide.id}:${slide.sourceLine}`
                const isActive = activeStreamSlideEntry?.slide.sourceLine === slide.sourceLine
                const notesList = trimmedQuery
                  ? copyData.notes.filter(
                      n =>
                        n.text.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                        n.version?.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                        n.source?.toLowerCase().includes(trimmedQuery.toLowerCase()),
                    )
                  : copyData.notes
                const displayNotes = notesList.length > 0 ? notesList : copyData.notes

                return (
                  <div key={key} className="fleet-deck-library-stream-slide-group">
                    <div
                      data-stream-slide-key={key}
                      className={`fleet-deck-library-stream-slidebar${isActive ? ' is-active' : ''}`}
                      onClick={() => {
                        setActiveStreamKey(key)
                        if (!slide.library && effectiveProject === hostProject && !selectedRevision) {
                          jumpMainDeckToSourceLine(mainEditor, sourceSnapshot.file, slide.sourceLine)
                        }
                      }}
                    >
                      <span
                        className="fleet-deck-library-stream-slidetitle"
                        dangerouslySetInnerHTML={{ __html: renderRich(slide.title) }}
                      />
                      <span
                        className={`fleet-deck-library-badge${slide.library ? '' : ' is-placed'}`}
                      >
                        {slide.library ? '.library' : 'deck'}
                      </span>
                      <UniversalCopyButton
                        title="Copy slide"
                        onCopy={() => handleCopyMaterial(copyData.wholeSlideRaw, 'slide', slide.id)}
                      />
                    </div>
                    <div className="fleet-deck-library-stream-notes">
                      {displayNotes.length === 0 ? (
                        <span className="fleet-deck-library-tile-notes-empty">No speaker notes</span>
                      ) : (
                        displayNotes.map(note => (
                          <div
                            key={note.id}
                            className={`fleet-deck-library-note-card${note.kind === 'discussion' ? ' is-discussion' : ''}`}
                          >
                            {(note.version || note.source || note.kind === 'discussion') && (
                              <div className="fleet-deck-library-note-meta">
                                {note.version && (
                                  <span className="fleet-deck-library-version-tag">
                                    v:{note.version}
                                  </span>
                                )}
                                {note.source && (
                                  <span className="fleet-deck-library-version-tag">
                                    {note.source}
                                  </span>
                                )}
                                {!note.version && !note.source && (
                                  <span className="fleet-deck-library-version-tag">discussion</span>
                                )}
                              </div>
                            )}
                            <div
                              className="fleet-deck-library-note-text"
                              dangerouslySetInnerHTML={{ __html: renderRich(note.text) }}
                            />
                            <UniversalCopyButton
                              title={
                                note.kind === 'discussion' ? 'Copy discussion note' : 'Copy note'
                              }
                              onCopy={() => handleCopyMaterial(note.rawText, note.kind)}
                            />
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="fleet-deck-library-stream-right">
              {activeStreamSlideEntry && (
                <>
                  <div className="fleet-deck-library-stream-pinned-caption">
                    <span
                      dangerouslySetInnerHTML={{
                        __html: renderRich(activeStreamSlideEntry.slide.title),
                      }}
                    />
                    <span
                      className={`fleet-deck-library-badge${activeStreamSlideEntry.slide.library ? '' : ' is-placed'}`}
                    >
                      {activeStreamSlideEntry.slide.library ? '.library' : 'deck'}
                    </span>
                  </div>
                  <DeckLibrarySlidePreviewBox
                    slide={activeStreamSlideEntry.slide}
                    deckHtmlPath={deckHtmlPath}
                    buildEpoch={buildEpoch}
                    wholeSlideRaw={activeStreamSlideEntry.copyData.wholeSlideRaw}
                    blocks={activeStreamSlideEntry.copyData.blocks}
                    onCopyMaterial={handleCopyMaterial}
                    renderRich={renderRich}
                  />
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
