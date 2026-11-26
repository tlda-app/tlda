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
import { createOutlineRichHtmlRenderer, extractQmdMacros, type KatexMacroMap, type OutlineRichHtml } from '../deckOutlineRichText'
import {
  deckPagePath,
  deckSlideHref,
  fetchDeckSource,
  listDeckProjects,
  type DeckProjectSummary,
} from '../deckOutlineSources'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { fetchShadowVersions, fetchSourceRevisions, type ShadowVersion } from '../historyStore'
import { htmlSourceLineAnchorAtCanvasPoint } from '../htmlSourceAnchors'
import { slideIframe } from '../deckNavHandshake'
import { currentSpeakerNoteLine } from '../deckLibrarySpeakerNote'
import { getActiveMacros } from '../katexMacros'
import { ProjectContext } from '../PanelContext'
import { subscribePref } from '../preferences'
import { readabilityStyleVars } from '../readabilityProfile'
import { SlidePicture } from '../SlidePicture'
import { loadPictureDeck, type PictureDeck } from '../slidePictures'
import { pictureCopyBoxes, sectionPictureNode, titlePictureNode } from '../deckLibraryPictures'
import { showAnySlidePreview } from '../sourceSlideHover'
import { onBuildProgressSignal } from '../useYjsSync'
import { getMainEditor } from '../wm/editor-host-bridge'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { DeckLibraryPicker } from './DeckLibraryPicker'
import { isTwoMarginLayoutShape } from './fleet-layout-plan'
import { restoreFleetPanel } from './fleet-maximize'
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

function DeckLibrarySlidePreviewBox({
  slide, deckHtmlPath, pictureDeck, project, file, sourceRevision, wholeSlideRaw, blocks, onCopyMaterial, renderRich,
}: {
  slide: DeckOutlineSlideNode
  deckHtmlPath: string
  pictureDeck: PictureDeck | null
  project: string
  file: string
  sourceRevision: string
  wholeSlideRaw: string
  blocks: SlideCopyableBlock[]
  onCopyMaterial: (rawText: string, kind: CopyableDeckKind, slideIdHint?: string) => void
  renderRich: (text: string) => OutlineRichHtml
}) {
  return <div className="fleet-deck-library-preview-box">
    {deckHtmlPath ? <SlidePicture project={project} file={file} slideId={slide.id} title={slide.title} documentPath={deckHtmlPath} deck={pictureDeck}>
      {(picture, current) => current && sourceRevision.startsWith(picture.sourceRevision) && picture.sourceRevision
        ? <div className="fleet-deck-library-hit-layer">
          {pictureCopyBoxes(picture.sourceBoxes, file, blocks).map(item =>
            <div key={item.block.id} className={`fleet-deck-library-block-zone is-${item.block.kind}`}
              style={{ left: `${item.left * 100}%`, top: `${item.top * 100}%`, width: `${item.width * 100}%`, height: `${item.height * 100}%` }}>
              {item.block.kind === 'bullet' && <button type="button" className="fleet-deck-library-bullet-marker-hit"
                title="Copy bullet" onClick={e => { e.stopPropagation(); onCopyMaterial(item.block.rawText, 'bullet') }} />}
              <UniversalCopyButton title={item.block.label} onCopy={() => onCopyMaterial(item.block.rawText, item.block.kind)} />
            </div>)}
        </div> : null}
    </SlidePicture> : <div className="fleet-deck-library-fallback-card">
      <div className="fleet-deck-library-fallback-title" dangerouslySetInnerHTML={renderRich(slide.title)} />
      {blocks.map(block => <div key={block.id} className="fleet-deck-library-fallback-item">
        {block.kind === 'bullet' ? <span className="fleet-deck-library-fallback-bullet"
          title="Click bullet marker to copy bullet" onClick={event => {
            event.stopPropagation()
            onCopyMaterial(block.rawText, 'bullet')
          }}>•</span> : <span className="fleet-outline-preview-tag">{block.tag} </span>}
        <span dangerouslySetInnerHTML={renderRich(block.text)} />
        <UniversalCopyButton title={block.label} onCopy={() => onCopyMaterial(block.rawText, block.kind)} />
      </div>)}
    </div>}
    <div className="fleet-deck-library-slide-copy">
      {deckHtmlPath && <button type="button" className="fleet-source-editor-face-btn fleet-deck-library-open" onClick={event => {
        event.stopPropagation()
        const near = event.currentTarget.getBoundingClientRect()
        if (event.currentTarget.closest('.fleet-maximized-panel')) restoreFleetPanel()
        void showAnySlidePreview(`${deckHtmlPath}#${encodeURIComponent(slide.id)}`, near, 'library-open')
      }}>Open</button>}
      {wholeSlideRaw && <UniversalCopyButton title="Copy slide" onCopy={() => onCopyMaterial(wholeSlideRaw, 'slide', slide.id)} />}
    </div>
  </div>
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
  const [pictureDeck, setPictureDeck] = useState<PictureDeck | null>(null)
  const [pictureReadyKey, setPictureReadyKey] = useState('')
  const [pictureError, setPictureError] = useState<string | null>(null)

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
  const renderRich = useMemo(
    () => createOutlineRichHtmlRenderer(macros, trimmedQuery),
    [macros, trimmedQuery],
  )

  const outline = useMemo(
    () => parseDeckOutline({ source: sourceSnapshot.source, sourceFile: sourceSnapshot.file, slides: pictureDeck?.slides }),
    [sourceSnapshot.source, sourceSnapshot.file, pictureDeck],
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

    if (outline.titleSlide) pushSlide(titlePictureNode(outline.titleSlide))
    for (const slide of outline.orphanSlides) pushSlide(slide)
    for (const sec of outline.sections) {
      items.push({ type: 'section', section: sec, library: false })
      pushSlide(sectionPictureNode(sec, sourceSnapshot.source))
      for (const slide of sec.slides) pushSlide(slide)
    }
    if (outline.library.length > 0) {
      for (const entry of outline.library) {
        if (entry.kind === 'section') {
          items.push({ type: 'section', section: entry, library: true })
          pushSlide(sectionPictureNode(entry, sourceSnapshot.source))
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

  const pictureScope = JSON.stringify([deckHtmlPath, buildEpoch])
  const pictureLoading = pictureReadyKey !== pictureScope
  useEffect(() => {
    let cancelled = false
    if (deckHtmlPath) void loadPictureDeck(deckHtmlPath, buildEpoch)
      .then(deck => { if (!cancelled) { setPictureDeck(deck); setPictureReadyKey(pictureScope); setPictureError(null) } })
      .catch(error => { if (!cancelled) setPictureError(String(error.message || error)) })
    return () => { cancelled = true }
  }, [deckHtmlPath, buildEpoch, pictureScope])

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

  const deckPage = doc?.pages?.find(page =>
    page.source?.file === sourceSnapshot.file && page.src?.includes('_tldaDeck=1'),
  )
  const builtRevision = !pictureLoading && pictureDeck?.sourceRevision
  const noteShapeId = !isExternalOrHistorical && builtRevision && builtRevision === sourceSnapshot.revision
    ? deckPage?.shapeId : undefined
  const readCurrentNote = useCallback((): string | null => {
    if (!noteShapeId || !deckPage?.src) return null
    const frame = slideIframe(noteShapeId)
    // The canvas can hold a cross-origin or reloading frame. Only its own
    // loaded, same-document source markers identify a Library card.
    const win = frame?.contentDocument?.defaultView as (Window & {
      Reveal?: { getCurrentSlide(): Element | null }
    }) | null
    if (!win || win.location.pathname !== new URL(deckPage.src, window.location.href).pathname) return null
    const slide = win.Reveal?.getCurrentSlide()
    if (!slide?.id) return null
    const entry = visibleSlides.find(entry => entry.slide.id === slide.id)
    if (!entry) return null
    const line = currentSpeakerNoteLine(slide, sourceSnapshot.file)
    if (!line) return null
    return entry.copyData.notes.find(note =>
      note.kind === 'note' && note.sourceLine <= line && line <= note.endLine,
    )?.id || null
  }, [noteShapeId, deckPage?.src, visibleSlides, sourceSnapshot.file])

  const [currentNote, setCurrentNote] = useState<string | null>(null)
  useEffect(() => {
    setCurrentNote(readCurrentNote())
    if (!noteShapeId) return
    const onReport = (event: MessageEvent) => {
      if (event.data?.type === 'tlda-fragment-state' && event.data.shapeId === noteShapeId &&
          event.source && event.source === slideIframe(noteShapeId)?.contentWindow) {
        setCurrentNote(readCurrentNote())
      }
    }
    window.addEventListener('message', onReport)
    return () => window.removeEventListener('message', onReport)
  }, [readCurrentNote, noteShapeId])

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
    const noteId = readCurrentNote()
    setCurrentNote(noteId)
    const card = noteId && bar?.parentElement?.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(noteId)}"]`)
    bar?.scrollIntoView({ block: 'start' })
    if (card) card.scrollIntoView({ block: 'nearest' })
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

      <div className="fleet-source-editor-facebar fleet-deck-library-toolbar">
        <DeckLibraryPicker
          label="Library deck source"
          value={selectedProject}
          onChange={value =>
            updateLibraryProps({
              sourceProject: value,
              sourceRevision: '',
            })
          }
          title="Choose current deck or another deck project"
          choices={[
            { value: '', label: `Current deck${hostDeckFile ? ` (${deckPagePath(hostDeckFile).replace(/\.html$/i, '')})` : ''}` },
            ...deckProjects.filter(p => p.name !== hostProject).map(p => ({ value: p.name, label: p.name })),
          ]}
        />

        {(shadowBuilds.length > 0 || sourceRevs.length > 0) && (
          <DeckLibraryPicker
            label="Library revision"
            value={selectedRevision}
            onChange={value => updateLibraryProps({ sourceRevision: value })}
            title="Choose live source, a recorded build, or a past source revision"
            choices={[
              { value: '', label: 'Live head' },
              ...shadowBuilds.map(b => ({ value: `build-${b.hash}`, label: `build @${b.hash.slice(0, 7)}`, group: 'Recorded builds' })),
              ...sourceRevs.map(r => ({ value: r.hash, label: `rev @${r.hash.slice(0, 7)}`, group: 'Source revisions' })),
            ]}
          />
        )}

        {layout === 'tiles' && (
          <div className="fleet-source-editor-depths" role="group" aria-label="Slide scope">
            {(['library', 'all'] as const).map(sc => (
              <button
                key={sc}
                type="button"
                className={`fleet-source-editor-depth-btn${scopeFilter === sc ? ' is-active' : ''}`}
                aria-pressed={scopeFilter === sc}
                onClick={() => setScopeFilter(sc)}
              >
                {sc === 'library' ? `.library (${outline.librarySlides.length})` : 'All'}
              </button>
            ))}
          </div>
        )}

        <div className="fleet-source-editor-faces" role="group" aria-label="Library layout">
          {(['tiles', 'stream'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              aria-pressed={layout === mode}
              className={`fleet-source-editor-face-btn${layout === mode ? ' is-active' : ''}`}
              onClick={() => updateLibraryProps({ layout: mode })}
            >
              {mode === 'tiles' ? 'Tiles' : 'Stream'}
            </button>
          ))}
        </div>

        {layout === 'stream' && effectiveProject === hostProject && !selectedRevision && (
          <button
            type="button"
            className="fleet-source-editor-notes-btn"
            title="Scroll notes stream to the deck's current slide"
            onClick={syncStreamToCurrentDeckSlide}
          >
            ↳ Sync
          </button>
        )}

        {layout === 'tiles' && (
          <button type="button" className={`fleet-source-editor-notes-btn${showNotes ? ' is-active' : ''}`}
            title="Show fixed-height scrolling speaker notes under each slide tile"
            aria-pressed={showNotes} onClick={() => updateLibraryProps({ showNotes: !showNotes })}>Notes</button>
        )}

        <div className="fleet-deck-library-search-wrap">
          <input
            type="search"
            className="tlda-composer-field fleet-deck-library-search"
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
        {pictureError && <div role="status" className="fleet-deck-library-empty">{pictureError}</div>}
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
                          window.postMessage({ type: 'tlda-slide-activate', projectName: effectiveProject, slideId: slide.id }, window.location.origin)
                        }
                      }}
                      dangerouslySetInnerHTML={renderRich(slide.title)}
                    />
                    <span
                      className={`fleet-deck-library-badge${slide.library ? '' : ' is-placed'}`}
                    >
                      {slide.library ? '.library' : 'deck'}
                    </span>
                    {copyData.wholeSlideRaw && <UniversalCopyButton
                      title="Copy slide"
                      onCopy={() => handleCopyMaterial(copyData.wholeSlideRaw, 'slide', slide.id)}
                    />}
                  </header>

                  <DeckLibrarySlidePreviewBox
                    slide={slide}
                    deckHtmlPath={deckHtmlPath}
                    pictureDeck={pictureLoading ? null : pictureDeck}
                    project={effectiveProject}
                    file={sourceSnapshot.file}
                    sourceRevision={sourceSnapshot.revision}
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
                            data-note-id={note.id}
                            aria-current={noteShapeId && currentNote === note.id ? true : undefined}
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
                              dangerouslySetInnerHTML={renderRich(note.text)}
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
                      dangerouslySetInnerHTML={renderRich(entry.section.title)}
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
                          window.postMessage({ type: 'tlda-slide-activate', projectName: effectiveProject, slideId: slide.id }, window.location.origin)
                        }
                      }}
                    >
                      <span
                        className="fleet-deck-library-stream-slidetitle"
                        dangerouslySetInnerHTML={renderRich(slide.title)}
                      />
                      <span
                        className={`fleet-deck-library-badge${slide.library ? '' : ' is-placed'}`}
                      >
                        {slide.library ? '.library' : 'deck'}
                      </span>
                      {copyData.wholeSlideRaw && <UniversalCopyButton
                        title="Copy slide"
                        onCopy={() => handleCopyMaterial(copyData.wholeSlideRaw, 'slide', slide.id)}
                      />}
                    </div>
                    <div className="fleet-deck-library-stream-notes">
                      {displayNotes.length === 0 ? (
                        <span className="fleet-deck-library-tile-notes-empty">No speaker notes</span>
                      ) : (
                        displayNotes.map(note => (
                          <div
                            key={note.id}
                            data-note-id={note.id}
                            aria-current={noteShapeId && currentNote === note.id ? true : undefined}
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
                              dangerouslySetInnerHTML={renderRich(note.text)}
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
                      dangerouslySetInnerHTML={renderRich(activeStreamSlideEntry.slide.title)}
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
                    pictureDeck={pictureLoading ? null : pictureDeck}
                    project={effectiveProject}
                    file={sourceSnapshot.file}
                    sourceRevision={sourceSnapshot.revision}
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
