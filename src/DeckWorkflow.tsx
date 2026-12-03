import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { HTMLContainer, stopEventPropagation, useEditor, useValue } from 'tldraw'
import { ACTIVE_CONFIG, PAGES_FROM, STORE_HTTP } from './activeConfig'
import { appendToken } from './authToken'
import { ProjectContext } from './PanelContext'
import { htmlIframeElements } from './htmlIframeRegistry'
import { ensureFleetAgentsHeld, useFleetAgentsSelection, useFleetIdentity } from './fleet-data-adapter'
import { getPref, setPref, subscribePref, whenPrefsLoaded } from './preferences'
import { onBuildProgressSignal } from './useYjsSync'
import { deckLayout, deckArrangementOptions, withMeasuredHeights, type DeckSlideRect } from './loaders/deckLayout'
import type { SvgDocument } from './loaders/types'
import { effectiveDepth, bindWalkthroughs, slideSources, sourceAtDepth, sourceSlideOrder } from '../shared/deck-workflow.mjs'
import { applyDeckDepths, clearDeckDepths, dependencyChangeNotice, depthContentNotices, depthSelections, depthSequenceNotices, type DeckDepthChoice, type Depth, type DepthSelection } from './deck-display-depth'
import { onOutsidePointerDown } from './outside-pointerdown'
import './classroom/BookLayersControl.css'
import './DeckWorkflow.css'

function useDeckSource(project: string, file: string, reload: unknown, revision?: string) {
  const [state, setState] = useState({ source: '', revision: '', error: '', loaded: false })
  useEffect(() => {
    setState({ source: '', revision: '', error: '', loaded: false })
    if (PAGES_FROM !== 'store' || !project || !file) return
    const abort = new AbortController()
    const query = revision ? `?revision=${encodeURIComponent(revision)}` : ''
    void fetch(appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(file)}${query}`), { signal: abort.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`Source ${file}: HTTP ${response.status}`)
        const actualRevision = response.headers.get('X-TLDA-Source-Revision') || ''
        if (revision && actualRevision !== revision) throw new Error(`Source ${file}: response does not identify the requested revision ${revision}`)
        const source = await response.text()
        if (!abort.signal.aborted) setState({ source, revision: actualRevision, error: '', loaded: true })
      }).catch(error => {
        if (!abort.signal.aborted) setState({ source: '', revision: '', error: error.message, loaded: false })
      })
    return () => abort.abort()
  }, [project, file, reload, revision])
  return state
}

export function DeckWorkflowControls({ document, currentSlide, deckLoads, arrangementControl }: {
  document: SvgDocument; currentSlide: number; deckLoads: number; arrangementControl?: React.ReactNode
}) {
  const controlsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let pressed: EventTarget | null = null
    return onOutsidePointerDown(
      target => { pressed = target; return false },
      () => {
        controlsRef.current?.querySelectorAll<HTMLDetailsElement>('details[open]').forEach(menu => {
          if (!pressed || !menu.contains(pressed as Node)) menu.open = false
        })
      },
    )
  }, [])
  const page = document.pages[0]
  // The deck's page route, which a slide link names: `/docs/<project>/<file>.html`.
  const pageRoute = useMemo(() => {
    try { return page?.src ? new URL(page.src, window.location.href).pathname : '' } catch { return '' }
  }, [page?.src])
  const slides = useMemo(() => document.slideInfo?.[0]?.slides || [], [document.slideInfo])
  const [sourceReload, setSourceReload] = useState(0)
  useEffect(() => onBuildProgressSignal(() => setSourceReload(value => value + 1)), [])
  const root = page?.source?.file || ''
  const source = useDeckSource(document.name, root, `${page?.src} ${deckLoads} ${sourceReload}`)
  const revision = document.slideInfo?.[0]?.build?.sourceRevision
  const rendered = useDeckSource(revision ? document.name : '', page?.source?.file || '', `${page?.src} ${deckLoads}`, revision)
  const [choice, setChoice] = useState<DeckDepthChoice>(() => getPref('deck-display-depths')[document.name] || {})
  const [notesShown, setNotesShown] = useState<boolean>(() => getPref('deck-speaker-notes') === true)
  const [ready, setReady] = useState(false)
  const [dependencyNotice, setDependencyNotice] = useState('')
  const identity = useFleetIdentity()
  const [ownAgent] = useFleetAgentsSelection(agents => agents.filter(agent => agent.id === identity.id), [identity.id])
  useEffect(() => {
    if (identity.id && ownAgent?.id !== identity.id) ensureFleetAgentsHeld([identity.id])
  }, [identity.id, ownAgent])
  useEffect(() => {
    const read = () => {
      setChoice(getPref('deck-display-depths')[document.name] || {})
      setNotesShown(getPref('deck-speaker-notes') === true)
    }
    const unsubscribe = subscribePref(read)
    void whenPrefsLoaded().then(() => { read(); setReady(true) })
    return unsubscribe
  }, [document.name])
  useEffect(() => {
    const shapeId = page?.shapeId
    if (!shapeId) return
    const syncFrame = (id: string) => {
      const frame = htmlIframeElements.get(id)
      frame?.contentWindow?.postMessage({ type: 'tlda-speaker-notes', show: notesShown }, '*')
    }
    const syncAll = () => {
      syncFrame(shapeId)
      syncFrame(`${shapeId}-writing`)
    }
    syncAll()
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-deck-extent') return
      if (event.data.shapeId === shapeId || event.data.shapeId === `${shapeId}-writing`) {
        syncFrame(event.data.shapeId)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [notesShown, page?.shapeId, deckLoads])
  const selections = depthSelections(choice)
  const baselines = JSON.stringify([...new Set(selections.map(selected => selected.revision || ''))].sort())
  useEffect(() => {
    const revisions = JSON.parse(baselines) as string[]
    setDependencyNotice('')
    if (!revisions.length) return
    if (!source.loaded) {
      setDependencyNotice('Source dependency comparison unavailable while source is loading.')
      return
    }
    if (!source.revision || revisions.includes('')) {
      setDependencyNotice('Source dependency comparison unavailable: a depth selection or current source has no exact source revision.')
      return
    }
    const abort = new AbortController()
    setDependencyNotice('Comparing source dependencies with your depth selection…')
    void Promise.all(revisions.filter(base => base !== source.revision).map(async base => {
      const query = new URLSearchParams({ base, head: source.revision })
      const response = await fetch(appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(document.name)}/source-changes?${query}`), { signal: abort.signal })
      const diff = await response.json()
      if (!response.ok) throw new Error(diff.error || `HTTP ${response.status}`)
      if (diff.base !== base || diff.head !== source.revision || !Array.isArray(diff.changed) || !Array.isArray(diff.deleted)) throw new Error('Source comparison did not identify the requested revisions')
      return diff
    })).then(diffs => {
      if (!abort.signal.aborted) setDependencyNotice(dependencyChangeNotice(root, diffs))
    }).catch(error => {
      if (!abort.signal.aborted) setDependencyNotice(`Source dependency comparison unavailable: ${error.message}`)
    })
    return () => abort.abort()
  }, [baselines, source.loaded, source.revision, document.name, root])
  useEffect(() => {
    const frames = [page?.shapeId, `${page?.shapeId}-writing`].flatMap(id => {
      const doc = htmlIframeElements.get(id)?.contentDocument
      return doc ? [doc] : []
    })
    frames.forEach(doc => applyDeckDepths(doc, choice))
    return () => frames.forEach(clearDeckDepths)
  }, [choice, page?.shapeId, deckLoads])

  // Camera movement repositions these controls every frame; unchanged source
  // comparisons must not parse the whole deck again on those renders.
  const sources = useMemo(() => (source.loaded && selections.length > 0) ? slideSources(source.source, slides) as Record<string, string | null> : {}, [source.loaded, selections.length, source.source, slides])
  const selection = (depth: Depth): DepthSelection => {
    const shownSources = rendered.loaded ? slideSources(rendered.source, slides) as Record<string, string | null> : {}
    return {
      depth,
      revision: rendered.revision,
      order: sourceSlideOrder(rendered.source, slides),
      source: Object.fromEntries(Object.entries(shownSources).map(([key, text]) => [key, text === null ? null : sourceAtDepth(text, depth)])),
    }
  }
  const save = (next: DeckDepthChoice) => setPref('deck-display-depths', { ...getPref('deck-display-depths'), [document.name]: next })
  const human = identity.identityResolved && !identity.needsIdentity && ownAgent?.id === identity.id && ownAgent?.human === true
  const contentNotices = useMemo(() => source.loaded ? depthContentNotices(choice, sources, slides) : [], [source.loaded, choice, sources, slides])
  const sequenceNotices = useMemo(() => source.loaded ? depthSequenceNotices(choice, source.source, slides) : [], [source.loaded, choice, source.source, slides])
  const disabledReasons: string[] = []
  if (!ready) disabledReasons.push('Loading your display-depth preferences.')
  if (!human) {
    if (!identity.identityResolved) disabledReasons.push('Resolving your human identity.')
    else if (!identity.id || identity.needsIdentity) disabledReasons.push('Choose your human identity before changing slide depth.')
    else if (!ownAgent || ownAgent.id !== identity.id) disabledReasons.push(`The human record for ${identity.name || identity.id} is not available yet.`)
    else disabledReasons.push('Only a human identity can change slide depth.')
  }
  if (!root) disabledReasons.push('The rendered deck does not identify its source file.')
  else if (!revision) disabledReasons.push('The rendered deck does not identify its source revision.')
  else if (!rendered.loaded) disabledReasons.push(rendered.error || 'Loading the rendered source for your depth selection.')
  const disabled = disabledReasons.length > 0
  const notices = [
    ...contentNotices,
    ...sequenceNotices,
    ...(dependencyNotice ? [dependencyNotice] : []),
  ]
  const status = [...notices, ...disabledReasons, ...(source.error ? [`${source.error}; depth comparison unavailable.`] : [])]
  const id = slides[currentSlide]?.id || ''
  return <div ref={controlsRef} className="deck-workflow-controls" onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation} onKeyDown={stopEventPropagation}>
    <div className="deck-options-toolbar">
      {arrangementControl}
      <details className="bookLayersControl deck-options" data-notices={notices.length > 0}>
        <summary className="bookLayersBadge" aria-label="Deck depth" title={notices.length ? notices.join('\n') : 'Deck depth'}>
          Depth {choice.global?.depth || 4} <span aria-hidden="true">⌄</span>
          {notices.length ? <span className="deck-notice-marker" aria-label="Slide notices available">•</span> : null}
        </summary>
        <div className="bookLayersPopup deck-options-popup">
          <label className="bookLayersOption">Deck depth <select aria-label="Deck display depth" value={choice.global?.depth || 4} disabled={disabled}
            onChange={event => { if (event.nativeEvent.isTrusted) save({ ...choice, global: selection(Number(event.target.value) as Depth) }) }}>
            <option value="2">2 · title + figure</option><option value="3">3 · main bullets</option><option value="4">4 · show all</option>
          </select></label>
          <label className="bookLayersOption">Slide {currentSlide + 1} depth <select aria-label={`Slide ${currentSlide + 1} display depth`} value={choice.slides?.[id]?.depth || 'inherit'} disabled={disabled || !id}
            onChange={event => {
              if (!event.nativeEvent.isTrusted) return
              const next = { ...choice.slides }
              if (event.target.value === 'inherit') delete next[id]
              else next[id] = selection(Number(event.target.value) as Depth)
              save({ ...choice, slides: next })
            }}>
            <option value="inherit">Inherit deck ({effectiveDepth({ global: choice.global }, id)})</option>
            <option value="2">2 · title + figure</option><option value="3">3 · main bullets</option><option value="4">4 · show all</option>
          </select></label>
          <label className="bookLayersOption">
            <input
              type="checkbox"
              aria-label="Show speaker notes"
              checked={notesShown}
              onChange={event => setPref('deck-speaker-notes', event.target.checked)}
            />
            Speaker notes
          </label>
          {status.map((text, index) => <span key={index} role="status">{text}</span>)}
          {id && pageRoute && <button type="button" className="bookLayersOption"
            title="Copy this slide's link: paste it in chat or a document, or rest on it in the source editor"
            onClick={() => { void navigator.clipboard?.writeText(`${pageRoute}#${id}`) }}>Copy link</button>}
        </div>
      </details>
    </div>
  </div>
}

export function DeckWalkthrough({ shape }: { shape: { id: string; props: { url?: string; source?: string } } }) {
  const editor = useEditor()
  const viewportHeight = useValue(`walkthrough-viewport-${shape.id}`, () => editor.getViewportScreenBounds().height / editor.getZoomLevel(), [editor, shape.id])
  const context = useContext(ProjectContext)
  const enabled = ACTIVE_CONFIG.name === 'testing' && PAGES_FROM === 'store' && String(shape.props.url).includes('_tldaDeck=1')
  const project = context?.projectName || ''
  const source = useDeckSource(enabled ? project : '', enabled ? shape.props.source || '' : '', shape.props.url)
  const [rects, setRects] = useState<Array<DeckSlideRect & { id?: string; sourceLine?: number }>>([])
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!enabled) return
    const measured = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-deck-extent' || event.data.shapeId !== shape.id) return
      if (event.source !== htmlIframeElements.get(shape.id)?.contentWindow) return
      const slides = withMeasuredHeights(event.data.slides || [])
      const layout = deckLayout(slides, { width: event.data.width, height: event.data.height, ...deckArrangementOptions(shape.props.url || '') })
      setRects(layout.rects.map((rect, i) => ({ ...rect, id: slides[i]?.id, sourceLine: slides[i]?.sourceLine })))
    }
    window.addEventListener('message', measured)
    return () => window.removeEventListener('message', measured)
  }, [enabled, shape.id, shape.props.url])
  useEffect(() => {
    if (!enabled || !container.current) return
    const nodes = [...container.current.querySelectorAll<HTMLElement>('[data-walkthrough-index]')]
    const measure = () => {
      const heights = Object.fromEntries(nodes.map(node => [node.dataset.walkthroughIndex, Math.ceil(node.offsetHeight + Number(node.dataset.walkthroughClearance))]))
      htmlIframeElements.get(shape.id)?.contentWindow?.postMessage({ type: 'tlda-walkthrough-heights', heights }, '*')
    }
    const observer = new ResizeObserver(measure)
    nodes.forEach(node => observer.observe(node))
    measure()
    return () => observer.disconnect()
  }, [enabled, shape.id, source, rects, viewportHeight])
  // Parsed only when the deck's source or its measured slides change; a
  // render for anything else (a keystroke elsewhere, the viewport) reuses it.
  const blocks = useMemo(() => (enabled && source.loaded ? bindWalkthroughs(source.source, rects) : []), [enabled, source.loaded, source.source, rects])
  if (!enabled || !source.loaded) return null
  return <HTMLContainer style={{ overflow: 'visible', pointerEvents: 'none' }}>
    <div ref={container}>
    {rects.map(rect => {
      const text = blocks.filter(block => block.slide === rect.id).map(block => block.text).join('\n\n')
      // Leave even a tall viewport's extra space above a fitted slide empty.
      // Panning changes the camera position, not this distance: he pans up to
      // read, while ordinary slide navigation never puts the words on screen.
      const clearance = Math.max(32, (viewportHeight - rect.height) / 2 + 32)
      return text ? <div key={rect.index} data-tlda-walkthrough-for={rect.id} data-walkthrough-index={rect.index} data-walkthrough-clearance={clearance} style={{
        position: 'absolute', left: rect.x, top: rect.y - clearance, width: rect.width,
        transform: 'translateY(-100%)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        fontSize: 20, lineHeight: 1.4, color: 'var(--tl-color-text)',
      }}>{text}</div> : null
    })}
    </div>
  </HTMLContainer>
}
