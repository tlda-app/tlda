import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import katex, { type KatexOptions } from 'katex'
import 'katex/dist/katex.min.css'
import { stopEventPropagation } from 'tldraw'
import { PAGES_FROM, STORE_HTTP } from './activeConfig'
import { appendToken } from './authToken'
import { getDeviceId, getHumanId, isDeviceReady } from './fleet/fleet-data.mjs'
import { useProjectPreambleMacros } from './fleet/useProjectPreambleMacros'
import { fetchShadowVersions, fetchSourceRevisions, type ShadowVersion } from './historyStore'
import { getActiveMacros } from './katexMacros'
import type { SvgDocument } from './loaders/types'
import {
  hideSlide,
  hideSlideUnlessIntoViewer,
  showAnySlidePreview,
  showSlide,
  slideForId,
  slideForSourceLine,
} from './sourceSlideHover'
import { onBuildProgressSignal } from './useYjsSync'
import {
  parseDeckOutline,
  type DeckOutlineItem,
  type DeckOutlineSectionNode,
  type DeckOutlineSlideNode,
} from '../shared/deck-outline.mjs'
import './DeckOutlineView.css'

export type OutlineDepth = 1 | 2 | 3 | 4 | 5

const DEPTH_LABELS: Record<OutlineDepth, string> = {
  1: 'Sections',
  2: 'Slide titles',
  3: 'Main beats',
  4: 'Sub-bullets',
  5: 'Full + notes',
}

type KatexMacroMap = NonNullable<KatexOptions['macros']>

interface KatexMacroExpander {
  consumeArgs(numArgs: number): unknown[][]
  pushTokens(tokens: unknown[]): void
}

const FALLBACK_TIP_MACROS: KatexMacroMap = {
  '\\texttip': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[0])
    return ''
  },
  '\\mathtip': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[0])
    return ''
  },
  '\\class': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[1])
    return ''
  },
}

function extractQmdMacros(tex: string): Record<string, string> {
  const out: Record<string, string> = {}
  const newcommandRe = /\\newcommand\{\\(\w+)\}(?:\[(\d+)\])?\{/g
  let match: RegExpExecArray | null
  while ((match = newcommandRe.exec(tex)) !== null) {
    const name = match[1]
    const argCount = match[2] ? Number(match[2]) : 0
    const start = newcommandRe.lastIndex
    let end = start
    let depth = 1
    while (end < tex.length && depth > 0) {
      if (tex[end] === '\\') {
        end += 2
        continue
      }
      if (tex[end] === '{') depth++
      if (tex[end] === '}') depth--
      end++
    }
    if (depth !== 0) continue
    let body = tex.slice(start, end - 1)
    if (argCount > 0) {
      body = body
        .replace(/#(?!#)(.)/g, (full, next: string) => {
          const paramIdx = Number(next)
          return Number.isInteger(paramIdx) && paramIdx >= 1 && paramIdx <= argCount
            ? full
            : `##${next}`
        })
        .replace(/\\hashmark(?![A-Za-z])/g, '##')
    } else {
      body = body.replace(/\\hashmark(?![A-Za-z])/g, '#')
    }
    if (name !== 'hashmark') {
      out[`\\${name}`] = body
    }
    newcommandRe.lastIndex = end
  }
  const opRe = /\\DeclareMathOperator(\*?)\{\\(\w+)\}\{([^}]+)\}/g
  while ((match = opRe.exec(tex)) !== null) {
    out[`\\${match[2]}`] = match[1] === '*' ? `\\operatorname*{${match[3]}}` : `\\operatorname{${match[3]}}`
  }
  return out
}

interface QuartoIncludeCandidate {
  primary: string
  fallback?: string
}

function normalizeRepoRelPath(segments: string[]): string | null {
  const resolved: string[] = []
  for (const seg of segments) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (!resolved.length) return null
      resolved.pop()
      continue
    }
    resolved.push(seg)
  }
  return resolved.length ? resolved.join('/') : null
}

function resolveQuartoIncludes(source: string, baseFile: string): QuartoIncludeCandidate[] {
  const baseParts = baseFile.split('/').slice(0, -1)
  const found: QuartoIncludeCandidate[] = []
  const seen = new Set<string>()
  for (const line of source.split(/\r?\n/)) {
    const m = line.match(/^\s*\{\{<\s*include\s+["']?([^"'\s>]+)["']?\s*>\}\}\s*$/)
    if (!m) continue
    const rawTarget = m[1].replace(/\\/g, '/')
    const isRootAnchored = rawTarget.startsWith('/')
    const rawParts = (isRootAnchored ? rawTarget.slice(1) : rawTarget).split('/')
    const primary = normalizeRepoRelPath(isRootAnchored ? rawParts : [...baseParts, ...rawParts])
    const rootFallback =
      !isRootAnchored && baseParts.length > 0 ? normalizeRepoRelPath(rawParts) : null
    const chosenPrimary = primary || rootFallback
    if (!chosenPrimary) continue
    const fallback =
      primary && rootFallback && rootFallback !== primary ? rootFallback : undefined
    const key = fallback ? `${chosenPrimary}|${fallback}` : chosenPrimary
    if (!seen.has(key)) {
      seen.add(key)
      found.push({ primary: chosenPrimary, fallback })
    }
  }
  return found
}

function computeOutlinePreviewAnchorRect(
  targetEl: HTMLElement,
  previewSize: { w: number; h: number },
): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  const rowRect = targetEl.getBoundingClientRect()
  const columnEl = targetEl.closest('.deck-outline-column')
  const headerEl = targetEl.closest('.deck-outline-overlay')?.querySelector('.deck-outline-header')
  const columnRight = columnEl ? columnEl.getBoundingClientRect().right : rowRect.right
  const headerBottom = headerEl ? Math.ceil(headerEl.getBoundingClientRect().bottom) : 52

  const vw = window.innerWidth
  const vh = window.innerHeight
  const margin = 8
  const desiredLeft = Math.round(columnRight + 22)
  const effectiveLeft = Math.max(margin, Math.min(desiredLeft, vw - previewSize.w - margin))

  const minMidY = Math.min(vh / 2, headerBottom + 8 + previewSize.h / 2)
  const maxMidY = Math.max(minMidY, vh - margin - previewSize.h / 2)
  const rowMidY = rowRect.top + rowRect.height / 2

  const midY =
    effectiveLeft >= columnRight + 8
      ? Math.max(minMidY, Math.min(maxMidY, rowMidY))
      : rowMidY < vh * 0.52
        ? maxMidY
        : minMidY

  return {
    left: desiredLeft,
    right: desiredLeft + 4,
    top: Math.round(midY - 12),
    bottom: Math.round(midY + 12),
    width: 4,
    height: 24,
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Render inline/display LaTeX math (`$...$` / `$$...$$`), inline code, and
 * lightweight bold/italic emphasis safely to HTML using project preamble macros.
 */
function renderOutlineRichHtml(text: string, macros: KatexMacroMap): string {
  if (!text) return ''
  const tokens: string[] = []
  const stash = (html: string) => {
    const idx = tokens.length
    tokens.push(html)
    return `@@TLDAOUTLINETOK${idx}@@`
  }

  // 1. Inline code spans
  let work = text.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stash(`<code>${escapeHtml(code)}</code>`),
  )

  // 2. Display math $$...$$
  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => {
    try {
      return stash(
        katex.renderToString(tex.trim(), {
          displayMode: true,
          throwOnError: false,
          strict: false,
          macros: { ...macros },
        }),
      )
    } catch {
      return stash(`<code>${escapeHtml(tex)}</code>`)
    }
  })

  // 3. Inline math $...$
  work = work.replace(/\$(?:\\.|[^$\n\\])+\$/g, (full: string) => {
    const tex = full.slice(1, -1)
    try {
      return stash(
        katex.renderToString(tex.trim(), {
          displayMode: false,
          throwOnError: false,
          strict: false,
          macros: { ...macros },
        }),
      )
    } catch {
      return stash(`<code>${escapeHtml(tex)}</code>`)
    }
  })

  // 4. Escape remaining plain text and apply lightweight **bold** / *italic*
  let safe = escapeHtml(work)
  safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  safe = safe.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')

  // 5. Restore stashed HTML
  return safe.replace(/@@TLDAOUTLINETOK(\d+)@@/g, (_m, idx: string) => tokens[Number(idx)] ?? '')
}

function formatShortTimestamp(tsSecondsOrMs: number | undefined): string {
  if (!tsSecondsOrMs) return ''
  const ms = tsSecondsOrMs < 1e12 ? tsSecondsOrMs * 1000 : tsSecondsOrMs
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

interface FallbackPreviewState {
  slide: DeckOutlineSlideNode
  focusItem?: DeckOutlineItem
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  versionBadge?: string
}

export interface DeckOutlineViewProps {
  document: SvgDocument
  currentSlide: number
  deckLoads: number
  depth: OutlineDepth
  onChangeDepth: (depth: OutlineDepth) => void
  onClose: () => void
  onSelectSlide: (slideIndex: number) => void
  onSelectFragment: (slideIndex: number, fragmentStep: number) => void
}

export function DeckOutlineView({
  document: doc,
  currentSlide,
  deckLoads,
  depth,
  onChangeDepth,
  onClose,
  onSelectSlide,
  onSelectFragment,
}: DeckOutlineViewProps) {
  const page = doc.pages[0]
  const pageSrc = page?.src || ''
  const sourceFile = page?.source?.file || ''
  const renderedRevision = doc.slideInfo?.[0]?.build?.sourceRevision || ''
  const slidesMeta = useMemo(() => doc.slideInfo?.[0]?.slides || [], [doc.slideInfo])

  const pageRoute = useMemo(() => {
    try {
      return pageSrc ? new URL(pageSrc, window.location.href).pathname : ''
    } catch {
      return ''
    }
  }, [pageSrc])

  const projectMacros = useProjectPreambleMacros(doc.name)
  const [includedMacros, setIncludedMacros] = useState<Record<string, string>>({})

  const [versionKey, setVersionKey] = useState<string>('current')
  const [showNotes, setShowNotes] = useState<boolean>(false)
  const [showIds, setShowIds] = useState<boolean>(false)
  const [expandedSlides, setExpandedSlides] = useState<Set<string>>(() => new Set())
  const [fallbackPreview, setFallbackPreview] = useState<FallbackPreviewState | null>(null)

  const [sourceReload, setSourceReload] = useState(0)
  useEffect(() => onBuildProgressSignal(() => setSourceReload(v => v + 1)), [])

  const [currentSourceRev, setCurrentSourceRev] = useState<string>('')
  const requestKey = `${doc.name}|${sourceFile}|${versionKey}|${renderedRevision}|${deckLoads}|${sourceReload}`
  const [fetchedSource, setFetchedSource] = useState<{
    key: string
    source: string
    revision: string
    error: string
  }>({ key: '', source: '', revision: '', error: '' })

  const sourceState = useMemo(() => {
    if (!doc.name || !sourceFile) {
      return {
        source: '',
        revision: '',
        loading: false,
        error: sourceFile ? '' : 'This deck page does not identify a `.qmd` source file.',
      }
    }
    if (PAGES_FROM !== 'store') {
      return {
        source: '',
        revision: '',
        loading: false,
        error: 'Deck source is unavailable outside store mode.',
      }
    }
    if (fetchedSource.key === requestKey) {
      return {
        source: fetchedSource.source,
        revision: fetchedSource.revision,
        loading: false,
        error: fetchedSource.error,
      }
    }
    return {
      source: fetchedSource.source,
      revision: fetchedSource.revision,
      loading: true,
      error: '',
    }
  }, [doc.name, sourceFile, fetchedSource, requestKey])

  const [shadowVersions, setShadowVersions] = useState<ShadowVersion[]>([])
  const [sourceRevisions, setSourceRevisions] = useState<ShadowVersion[]>([])

  // Load shadow builds + source revision history for the Version Selector
  useEffect(() => {
    if (PAGES_FROM !== 'store' || !doc.name) return
    let alive = true
    void fetchShadowVersions(doc.name, 30).then(list => {
      if (alive) setShadowVersions(list)
    })
    void fetchSourceRevisions(doc.name, 30)
      .then(list => {
        if (alive) setSourceRevisions(list)
      })
      .catch(() => {
        if (alive) setSourceRevisions([])
      })
    return () => {
      alive = false
    }
  }, [doc.name, sourceReload])

  // Load selected version's `.qmd` source
  useEffect(() => {
    if (!doc.name || !sourceFile || PAGES_FROM !== 'store') return

    const abort = new AbortController()

    const load = async () => {
      if (versionKey.startsWith('shadow:')) {
        const hash = versionKey.slice('shadow:'.length)
        const url = appendToken(
          `${STORE_HTTP}/api/projects/${encodeURIComponent(doc.name)}/history/shadow/source?version=${encodeURIComponent(hash)}&file=${encodeURIComponent(sourceFile)}`,
        )
        const res = await fetch(url, { signal: abort.signal })
        if (!res.ok) throw new Error(`History snapshot ${hash.slice(0, 7)}: HTTP ${res.status}`)
        const data = await res.json()
        return { source: String(data?.content ?? ''), revision: String(data?.version || hash) }
      }

      const revParam =
        versionKey === 'rendered'
          ? renderedRevision
          : versionKey.startsWith('source:')
            ? versionKey.slice('source:'.length)
            : ''
      const query = revParam ? `?revision=${encodeURIComponent(revParam)}` : ''
      const url = appendToken(
        `${STORE_HTTP}/api/projects/${encodeURIComponent(doc.name)}/source/${encodeURIComponent(sourceFile)}${query}`,
      )
      const res = await fetch(url, { signal: abort.signal })
      if (!res.ok) throw new Error(`Source ${sourceFile}: HTTP ${res.status}`)
      const revHeader = res.headers.get('X-TLDA-Source-Revision') || revParam || ''
      const text = await res.text()
      if (versionKey === 'current') setCurrentSourceRev(revHeader)
      return { source: text, revision: revHeader }
    }

    void load()
      .then(({ source, revision }) => {
        if (!abort.signal.aborted) {
          setFetchedSource({ key: requestKey, source, revision, error: '' })
        }
      })
      .catch(err => {
        if (!abort.signal.aborted) {
          setFetchedSource({ key: requestKey, source: '', revision: '', error: err?.message || String(err) })
        }
      })

    return () => abort.abort()
  }, [doc.name, sourceFile, versionKey, renderedRevision, requestKey])

  // Load any `{{< include ... >}}` preambles transitively referenced by the `.qmd`
  // source so deck-defined `\newcommand`s (such as `\explain`, `\ingroupa`, `\mua`) render in KaTeX.
  // Falls back to project-root relative paths when subdirectory symlinks (e.g. `decks/shared`) are absent.
  useEffect(() => {
    if (!doc.name || !sourceFile || !sourceState.source || PAGES_FROM !== 'store') return
    const initial = resolveQuartoIncludes(sourceState.source, sourceFile)
    if (!initial.length) return
    let alive = true
    const abort = new AbortController()
    const run = async () => {
      const merged: Record<string, string> = {}
      const visited = new Set<string>([sourceFile])
      let frontier = initial
      for (let hop = 0; hop < 4 && frontier.length > 0; hop++) {
        const batch = frontier.filter(
          item => !visited.has(item.primary) && (!item.fallback || !visited.has(item.fallback)),
        )
        if (!batch.length) break
        const results = await Promise.all(
          batch.map(async item => {
            const candidates = item.fallback ? [item.primary, item.fallback] : [item.primary]
            for (const candidate of candidates) {
              if (visited.has(candidate)) continue
              visited.add(candidate)
              try {
                const r = await fetch(
                  appendToken(
                    `${STORE_HTTP}/api/projects/${encodeURIComponent(doc.name)}/source/${encodeURIComponent(candidate)}`,
                  ),
                  { signal: abort.signal },
                )
                if (r.ok) {
                  return { resolvedPath: candidate, text: await r.text() }
                }
              } catch {
                // try fallback candidate if available
              }
            }
            return { resolvedPath: item.primary, text: '' }
          }),
        )
        const nextFrontier: QuartoIncludeCandidate[] = []
        for (const { resolvedPath, text } of results) {
          if (!text) continue
          Object.assign(merged, extractQmdMacros(text))
          for (const child of resolveQuartoIncludes(text, resolvedPath)) {
            if (!visited.has(child.primary) || (child.fallback && !visited.has(child.fallback))) {
              nextFrontier.push(child)
            }
          }
        }
        frontier = nextFrontier
      }
      if (alive && !abort.signal.aborted) {
        setIncludedMacros(merged)
      }
    }
    void run()
    return () => {
      alive = false
      abort.abort()
    }
  }, [doc.name, sourceFile, sourceState.source])

  const inlineMacros = useMemo(
    () => (sourceState.source ? extractQmdMacros(sourceState.source) : {}),
    [sourceState.source],
  )
  const macros = useMemo<KatexMacroMap>(
    () => ({
      ...FALLBACK_TIP_MACROS,
      ...getActiveMacros(),
      ...includedMacros,
      ...inlineMacros,
      ...projectMacros,
    }),
    [includedMacros, inlineMacros, projectMacros],
  )

  const hoverTokenRef = useRef(0)

  const dismissOutlineHover = useCallback(() => {
    hoverTokenRef.current += 1
    hideSlide()
    setFallbackPreview(null)
  }, [])

  // Keyboard handling: Escape closes; 1..5 switches depth
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismissOutlineHover()
        onClose()
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) return
      if (event.key >= '1' && event.key <= '5') {
        event.preventDefault()
        onChangeDepth(Number(event.key) as OutlineDepth)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, onChangeDepth, dismissOutlineHover])

  // Ensure any live slide hover preview closes on unmount
  useEffect(
    () => () => {
      hoverTokenRef.current += 1
      hideSlide()
    },
    [],
  )

  const isHistoricalVersion = versionKey !== 'current' && versionKey !== 'rendered'
  const historicalHtmlPage = useMemo(
    () => (sourceFile ? sourceFile.replace(/\.(?:qmd|Rmd|md|ipynb)$/i, '.html') : ''),
    [sourceFile],
  )

  const activeVersionBadge = useMemo(() => {
    if (versionKey === 'current') return null
    if (versionKey === 'rendered') {
      return `read-only · rendered build ${renderedRevision.slice(0, 7)}`
    }
    if (versionKey.startsWith('shadow:')) {
      const hash = versionKey.slice('shadow:'.length)
      const found = shadowVersions.find(v => v.hash === hash)
      const ts = formatShortTimestamp(found?.timestamp)
      return `read-only · version ${hash.slice(0, 7)}${ts ? ` · ${ts}` : ''}`
    }
    if (versionKey.startsWith('source:')) {
      const hash = versionKey.slice('source:'.length)
      const found = sourceRevisions.find(v => v.hash === hash)
      const ts = formatShortTimestamp(found?.timestamp)
      return `read-only · revision ${hash.slice(0, 7)}${ts ? ` · ${ts}` : ''}`
    }
    return null
  }, [versionKey, renderedRevision, shadowVersions, sourceRevisions])

  const outline = useMemo(
    () =>
      parseDeckOutline({
        source: sourceState.source,
        slides: isHistoricalVersion ? [] : slidesMeta,
        sourceFile,
      }),
    [sourceState.source, isHistoricalVersion, slidesMeta, sourceFile],
  )

  const toggleSlideExpansion = useCallback((slideKey: string) => {
    setExpandedSlides(prev => {
      const next = new Set(prev)
      if (next.has(slideKey)) next.delete(slideKey)
      else next.add(slideKey)
      return next
    })
  }, [])

  const handleHoverEnter = useCallback(
    (
      event: ReactMouseEvent<HTMLElement>,
      slide: DeckOutlineSlideNode,
      focusItem?: DeckOutlineItem,
    ) => {
      const token = ++hoverTokenRef.current
      const targetEl = event.currentTarget
      const rectObj = targetEl.getBoundingClientRect()
      const columnEl = targetEl.closest('.deck-outline-column')
      const columnRight = columnEl ? columnEl.getBoundingClientRect().right : rectObj.right
      const fallbackRect = {
        left: rectObj.left,
        top: rectObj.top,
        right: columnRight,
        bottom: rectObj.bottom,
        width: Math.max(rectObj.width, columnRight - rectObj.left),
        height: rectObj.height,
      }

      const targetLine = focusItem?.sourceLine ?? slide.sourceLine
      const explicitStep =
        focusItem?.fragmentStep !== undefined ? focusItem.fragmentStep : undefined

      const canUseAnnotationViewer =
        isDeviceReady() && Boolean(getHumanId()) && Boolean(getDeviceId())

      const placeFragment =
        slide.id && /^[A-Za-z][\w.-]*$/.test(slide.id)
          ? `${slide.id}${explicitStep !== undefined ? `:frame-${explicitStep + 1}` : ''}`
          : `L${targetLine}`

      if (!isHistoricalVersion && !slide.library && canUseAnnotationViewer) {
        const found =
          (sourceFile ? slideForSourceLine(sourceFile, targetLine) : null) ??
          (pageRoute && slide.id ? slideForId(pageRoute, slide.id) : null)

        if (found) {
          setFallbackPreview(null)
          const anchorRect = computeOutlinePreviewAnchorRect(targetEl, { w: 650, h: 450 })
          showSlide(
            { box: found.box, step: explicitStep ?? found.step },
            anchorRect,
            'deck-outline',
          )
          return
        }

        if (pageRoute) {
          setFallbackPreview(null)
          const anchorRect = computeOutlinePreviewAnchorRect(targetEl, { w: 640, h: 360 })
          void showAnySlidePreview(
            `${pageRoute}#${placeFragment}`,
            anchorRect,
            'deck-outline',
            () => hoverTokenRef.current === token,
          ).then(opened => {
            if (!opened && hoverTokenRef.current === token) {
              setFallbackPreview({
                slide,
                focusItem,
                rect: fallbackRect,
                versionBadge: activeVersionBadge || undefined,
              })
            }
          })
          return
        }
      }

      if (
        versionKey.startsWith('shadow:') &&
        !slide.library &&
        canUseAnnotationViewer &&
        doc.name &&
        historicalHtmlPage
      ) {
        const hash7 = versionKey.slice('shadow:'.length).slice(0, 7)
        const encodedPage = historicalHtmlPage.split('/').map(encodeURIComponent).join('/')
        const shadowHref = `/docs/${encodeURIComponent(doc.name)}/history/shadow-${encodeURIComponent(hash7)}/quarto/${encodedPage}#${placeFragment}`
        const anchorRect = computeOutlinePreviewAnchorRect(targetEl, { w: 640, h: 360 })
        setFallbackPreview(null)
        void showAnySlidePreview(
          shadowHref,
          anchorRect,
          'deck-outline',
          () => hoverTokenRef.current === token,
        ).then(opened => {
          if (!opened && hoverTokenRef.current === token) {
            setFallbackPreview({
              slide,
              focusItem,
              rect: fallbackRect,
              versionBadge: activeVersionBadge || undefined,
            })
          }
        })
        return
      }

      hideSlide()
      setFallbackPreview({
        slide,
        focusItem,
        rect: fallbackRect,
        versionBadge: activeVersionBadge || undefined,
      })
    },
    [
      isHistoricalVersion,
      sourceFile,
      pageRoute,
      versionKey,
      doc.name,
      historicalHtmlPage,
      activeVersionBadge,
    ],
  )

  const handleHoverLeave = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    hoverTokenRef.current += 1
    const related = event.relatedTarget
    if (
      related instanceof Element &&
      related.closest('.deck-outline-slide-header, .deck-outline-item')
    ) {
      return
    }
    hideSlideUnlessIntoViewer(event.nativeEvent)
    setFallbackPreview(null)
  }, [])

  const handleJumpToSlide = useCallback(
    (slideIndex: number, fragmentStep?: number) => {
      dismissOutlineHover()
      onClose()
      if (fragmentStep !== undefined && fragmentStep > 0) {
        onSelectFragment(slideIndex, fragmentStep)
      } else {
        onSelectSlide(slideIndex)
      }
    },
    [dismissOutlineHover, onClose, onSelectFragment, onSelectSlide],
  )

  // Deduplicate source revisions that already appear as current or shadow hashes
  const filteredSourceRevisions = useMemo(() => {
    const seen = new Set<string>([
      currentSourceRev.slice(0, 7),
      renderedRevision.slice(0, 7),
      ...shadowVersions.map(v => v.hash.slice(0, 7)),
    ])
    return sourceRevisions.filter(v => {
      const h7 = v.hash.slice(0, 7)
      if (seen.has(h7)) return false
      seen.add(h7)
      return true
    })
  }, [currentSourceRev, renderedRevision, shadowVersions, sourceRevisions])

  const renderBackingSummaryLabel = (slide: DeckOutlineSlideNode): string | null => {
    if (depth >= 5) return null
    const parts: string[] = []
    if (depth === 2) {
      if (slide.items.length > 0) parts.push(`${slide.items.length} beat${slide.items.length === 1 ? '' : 's'}`)
    } else if (depth === 3) {
      if (slide.backing.subBulletCount > 0) parts.push(`${slide.backing.subBulletCount} sub`)
    } else if (depth === 4) {
      if (slide.backing.deepBulletCount > 0) parts.push(`${slide.backing.deepBulletCount} deep`)
    }
    if (depth === 2 && slide.backing.figureCount > 0) parts.push(`${slide.backing.figureCount} fig`)
    if (depth < 5 && slide.backing.tableCount > 0 && slide.items.some(it => it.rawTable)) {
      parts.push(`${slide.backing.tableCount} tbl`)
    }
    if (!showNotes && slide.backing.hasNotes) parts.push('notes')
    const idCount = Object.keys(slide.backing.byId).length
    if (depth <= 3 && idCount > 0 && parts.length === 0) parts.push(`${idCount} id${idCount === 1 ? '' : 's'}`)
    return parts.length > 0 ? `+${parts.join(' · ')}` : null
  }

  const renderItem = (
    slide: DeckOutlineSlideNode,
    item: DeckOutlineItem,
    effectiveDepth: OutlineDepth,
    idxKey: string,
  ) => {
    if (item.kind === 'r-stack-frame') {
      const frameItems = item.frameItems || []
      return (
        <li
          key={idxKey}
          className="deck-outline-item deck-outline-item--frame"
          onMouseEnter={e => {
            e.stopPropagation()
            handleHoverEnter(e, slide, item)
          }}
          onMouseLeave={handleHoverLeave}
        >
          <div className="deck-outline-item-row">
            <div className="deck-outline-item-body">
              <span className="deck-outline-badge deck-outline-badge--tag">{item.tag}</span>
              {showIds && item.id && (
                <span className="deck-outline-badge deck-outline-badge--id">#{item.id}</span>
              )}{' '}
              {frameItems.length === 1 && frameItems[0].kind !== 'bullet' ? (
                <>
                  {frameItems[0].tag && (
                    <span className="deck-outline-badge deck-outline-badge--tag">
                      {frameItems[0].tag}
                    </span>
                  )}
                  <span
                    dangerouslySetInnerHTML={{
                      __html: renderOutlineRichHtml(frameItems[0].text, macros),
                    }}
                  />
                </>
              ) : null}
            </div>
            {!isHistoricalVersion && slide.slideIndex !== null && item.fragmentStep !== undefined && (
              <button
                type="button"
                className="deck-outline-jump-btn"
                title={`Jump to Slide ${slide.slideNumber}, step ${item.fragmentStep + 1}`}
                onClick={e => {
                  e.stopPropagation()
                  handleJumpToSlide(slide.slideIndex!, item.fragmentStep)
                }}
              >
                Step {(item.fragmentStep ?? 0) + 1} ↗
              </button>
            )}
          </div>
          {(frameItems.length > 1 || (frameItems.length === 1 && frameItems[0].kind === 'bullet')) && (
            <ul className="deck-outline-items">
              {frameItems.map((fi, fiIdx) =>
                renderItem(slide, fi, effectiveDepth, `${idxKey}-f${fiIdx}`),
              )}
            </ul>
          )}
        </li>
      )
    }

    const visibleChildren =
      item.kind === 'bullet' && effectiveDepth >= 4
        ? (item.children || []).filter(ch => (ch.level ?? 2) === 2 || effectiveDepth >= 5)
        : []

    return (
      <li
        key={idxKey}
        className="deck-outline-item"
        onMouseEnter={e => {
          e.stopPropagation()
          handleHoverEnter(e, slide, item)
        }}
        onMouseLeave={handleHoverLeave}
      >
        <div className="deck-outline-item-body">
          {item.tag && (
            <span className="deck-outline-badge deck-outline-badge--tag">{item.tag}</span>
          )}
          <span
            dangerouslySetInnerHTML={{
              __html: renderOutlineRichHtml(item.text, macros),
            }}
          />
          {showIds && item.id && (
            <>
              {' '}
              <span className="deck-outline-badge deck-outline-badge--id">#{item.id}</span>
            </>
          )}
        </div>
        {item.kind === 'table' && effectiveDepth >= 5 && item.rawTable && (
          <pre className="deck-outline-table-raw">{item.rawTable}</pre>
        )}
        {visibleChildren.length > 0 && (
          <ul className="deck-outline-items">
            {visibleChildren.map((ch, cIdx) =>
              renderItem(slide, ch, effectiveDepth, `${idxKey}-c${cIdx}`),
            )}
          </ul>
        )}
      </li>
    )
  }

  const renderSlide = (slide: DeckOutlineSlideNode) => {
    const slideKey = `${slide.id}:${slide.sourceLine}`
    const isExpanded = expandedSlides.has(slideKey)
    const effectiveSlideDepth: OutlineDepth = isExpanded ? 5 : depth
    const isCurrent = !isHistoricalVersion && slide.slideIndex !== null && slide.slideIndex === currentSlide
    const backingChip = renderBackingSummaryLabel(slide)
    const notesVisible = effectiveSlideDepth >= 5 || showNotes

    return (
      <div
        key={slideKey}
        className={`deck-outline-slide${isCurrent ? ' deck-outline-slide--current' : ''}`}
        data-slide-id={slide.id}
        data-source-line={slide.sourceLine}
      >
        <div
          className="deck-outline-slide-header"
          onMouseEnter={e => handleHoverEnter(e, slide)}
          onMouseLeave={handleHoverLeave}
        >
          <div className="deck-outline-slide-title-wrap">
            <h3
              className="deck-outline-slide-title"
              dangerouslySetInnerHTML={{
                __html: renderOutlineRichHtml(slide.title, macros),
              }}
            />
            {showIds && slide.id && (
              <span className="deck-outline-badge deck-outline-badge--id">#{slide.id}</span>
            )}
            {slide.locked && (
              <span className="deck-outline-badge deck-outline-badge--locked">Locked</span>
            )}
            {slide.library && (
              <span className="deck-outline-badge deck-outline-badge--library">Library</span>
            )}
            {slide.empty && (
              <span className="deck-outline-badge deck-outline-badge--empty">Empty</span>
            )}
          </div>

          <div className="deck-outline-slide-actions">
            {backingChip && (
              <button
                type="button"
                className={`deck-outline-backing-btn${isExpanded ? ' deck-outline-backing-btn--active' : ''}`}
                aria-expanded={isExpanded}
                title="Expand or collapse this slide's backing bullets, figures, tables, and notes inline"
                onClick={e => {
                  e.stopPropagation()
                  toggleSlideExpansion(slideKey)
                }}
              >
                {isExpanded ? 'Collapse details' : backingChip}
              </button>
            )}
            {!isHistoricalVersion && slide.slideIndex !== null && !slide.library && (
              <button
                type="button"
                className="deck-outline-jump-btn"
                aria-label={`Jump to Slide ${slide.slideNumber}: ${slide.title}`}
                onClick={e => {
                  e.stopPropagation()
                  handleJumpToSlide(slide.slideIndex!)
                }}
              >
                Slide {slide.slideNumber} ↗
              </button>
            )}
          </div>
        </div>

        {effectiveSlideDepth >= 3 && slide.items.length > 0 && (
          <ul className="deck-outline-items">
            {slide.items.map((item, idx) =>
              renderItem(slide, item, effectiveSlideDepth, `${slideKey}-i${idx}`),
            )}
          </ul>
        )}

        {isExpanded && Object.keys(slide.backing.byId).length > 0 && (
          <div className="deck-outline-backing-drawer">
            <div className="deck-outline-backing-title">Backing IDs on slide</div>
            {Object.values(slide.backing.byId).map(entry => (
              <div key={`${entry.id}-${entry.sourceLine}`}>
                <span className="deck-outline-badge deck-outline-badge--id">#{entry.id}</span>{' '}
                <span>({entry.kind}, L{entry.sourceLine})</span> —{' '}
                <span
                  dangerouslySetInnerHTML={{
                    __html: renderOutlineRichHtml(entry.summary, macros),
                  }}
                />
              </div>
            ))}
          </div>
        )}

        {notesVisible &&
          slide.notes.map((note, nIdx) => (
            <div
              key={`${slideKey}-note-${nIdx}`}
              className="deck-outline-notes"
              dangerouslySetInnerHTML={{
                __html: `<strong>Notes:</strong> ${renderOutlineRichHtml(note.text, macros)}`,
              }}
            />
          ))}
      </div>
    )
  }

  const renderSection = (sec: DeckOutlineSectionNode, secIdx: number) => {
    const secKey = `${sec.id}:${sec.sourceLine}`
    return (
      <section key={secKey} className="deck-outline-section" data-section-id={sec.id}>
        <div className="deck-outline-section-row">
          <h2 className="deck-outline-section-heading">
            <span className="deck-outline-section-num">§{secIdx + 1}</span>
            <span
              dangerouslySetInnerHTML={{
                __html: renderOutlineRichHtml(sec.title, macros),
              }}
            />
            {showIds && sec.id && (
              <span className="deck-outline-badge deck-outline-badge--id">#{sec.id}</span>
            )}
            {sec.locked && (
              <span className="deck-outline-badge deck-outline-badge--locked">Locked</span>
            )}
          </h2>
          <div className="deck-outline-slide-actions">
            <span className="deck-outline-section-count">
              {sec.slides.length} slide{sec.slides.length === 1 ? '' : 's'}
            </span>
            {!isHistoricalVersion && sec.slideIndex !== null && !sec.library && (
              <button
                type="button"
                className="deck-outline-jump-btn"
                onClick={() => handleJumpToSlide(sec.slideIndex!)}
              >
                Slide {sec.slideNumber} ↗
              </button>
            )}
          </div>
        </div>

        {depth >= 3 && sec.epigraphItems.length > 0 && (
          <ul className="deck-outline-items">
            {sec.epigraphItems.map((it, idx) =>
              renderItem(
                {
                  kind: 'slide',
                  id: sec.id,
                  explicitId: sec.explicitId,
                  title: sec.title,
                  rawTitle: sec.rawTitle,
                  sectionTitle: sec.title,
                  sectionId: sec.id,
                  sourceLine: sec.sourceLine,
                  endLine: sec.endLine,
                  rawSource: '',
                  slideIndex: sec.slideIndex,
                  slideNumber: sec.slideNumber,
                  frames: 1,
                  locked: sec.locked,
                  library: sec.library,
                  unplaced: sec.unplaced,
                  empty: false,
                  items: sec.epigraphItems,
                  notes: sec.notes,
                  backing: {
                    subBulletCount: 0,
                    deepBulletCount: 0,
                    figureCount: 0,
                    tableCount: 0,
                    setupChunkCount: 0,
                    hasNotes: false,
                    notePreview: null,
                    byId: {},
                    entries: [],
                  },
                },
                it,
                depth,
                `${secKey}-epi-${idx}`,
              ),
            )}
          </ul>
        )}

        {depth >= 2 && sec.slides.map(slide => renderSlide(slide))}
      </section>
    )
  }

  // Position fallback preview beside hovered row without clipping off-screen
  const fallbackStyle = useMemo(() => {
    if (!fallbackPreview) return undefined
    const { rect } = fallbackPreview
    const cardW = Math.min(380, window.innerWidth - 32)
    const spaceRight = window.innerWidth - rect.right
    const left =
      spaceRight >= cardW + 24
        ? rect.right + 12
        : Math.max(16, Math.min(window.innerWidth - cardW - 16, rect.right - cardW))
    const top = Math.max(58, Math.min(window.innerHeight - 260, rect.top))
    return { left, top }
  }, [fallbackPreview])

  return (
    <div
      className="deck-outline-overlay"
      role="region"
      aria-label="Deck outline view"
      onPointerDown={stopEventPropagation}
      onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation}
      onTouchEnd={stopEventPropagation}
      onTouchMove={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
      onKeyDown={stopEventPropagation}
    >
      <header className="deck-outline-header">
        <div className="deck-outline-title-group">
          <h1 className="deck-outline-title">
            {outline.title || doc.title || doc.name}
          </h1>
          <div className="deck-outline-meta">
            <span>{sourceFile || doc.name}</span>
            <span>·</span>
            <span>
              {outline.stats.sectionCount} section{outline.stats.sectionCount === 1 ? '' : 's'},{' '}
              {outline.stats.slideCount} slide{outline.stats.slideCount === 1 ? '' : 's'}
              {outline.stats.librarySlideCount > 0
                ? `, ${outline.stats.librarySlideCount} library`
                : ''}
            </span>
            {activeVersionBadge && (
              <span className="deck-outline-readonly-badge">({activeVersionBadge})</span>
            )}
          </div>
        </div>

        <div className="deck-outline-controls">
          <div className="deck-outline-depth-group" role="group" aria-label="Outline depth">
            <span className="deck-outline-depth-label">Depth</span>
            {([1, 2, 3, 4, 5] as OutlineDepth[]).map(d => (
              <button
                key={d}
                type="button"
                className={`deck-outline-depth-btn${depth === d ? ' deck-outline-depth-btn--active' : ''}`}
                aria-pressed={depth === d}
                aria-label={`Outline depth ${d}: ${DEPTH_LABELS[d]}`}
                title={`${d} · ${DEPTH_LABELS[d]}`}
                onClick={() => onChangeDepth(d)}
              >
                {d}
              </button>
            ))}
            <span className="deck-outline-depth-desc">{DEPTH_LABELS[depth]}</span>
          </div>

          <select
            className="deck-outline-select"
            aria-label="Outline version"
            value={versionKey}
            onChange={e => {
              dismissOutlineHover()
              setVersionKey(e.target.value)
            }}
          >
            <option value="current">
              Current source{currentSourceRev ? ` (${currentSourceRev.slice(0, 7)})` : ''}
            </option>
            {renderedRevision && renderedRevision !== currentSourceRev && (
              <option value="rendered">
                Rendered build ({renderedRevision.slice(0, 7)})
              </option>
            )}
            {shadowVersions.length > 0 && (
              <optgroup label="Recorded builds">
                {shadowVersions.map(v => {
                  const ts = formatShortTimestamp(v.timestamp)
                  return (
                    <option key={`shadow:${v.hash}`} value={`shadow:${v.hash}`}>
                      version {v.hash.slice(0, 7)}
                      {ts ? ` · ${ts}` : ''}
                    </option>
                  )
                })}
              </optgroup>
            )}
            {filteredSourceRevisions.length > 0 && (
              <optgroup label="Source revisions">
                {filteredSourceRevisions.map(v => {
                  const ts = formatShortTimestamp(v.timestamp)
                  return (
                    <option key={`source:${v.hash}`} value={`source:${v.hash}`}>
                      rev {v.hash.slice(0, 7)}
                      {ts ? ` · ${ts}` : ''}
                    </option>
                  )
                })}
              </optgroup>
            )}
          </select>

          <button
            type="button"
            className={`deck-outline-pill-btn${showNotes || depth === 5 ? ' deck-outline-pill-btn--active' : ''}`}
            aria-pressed={showNotes || depth === 5}
            disabled={depth === 5}
            title={depth === 5 ? 'Speaker notes are always shown at depth 5' : 'Toggle speaker notes'}
            onClick={() => setShowNotes(v => !v)}
          >
            Notes
          </button>

          <button
            type="button"
            className={`deck-outline-pill-btn${showIds ? ' deck-outline-pill-btn--active' : ''}`}
            aria-pressed={showIds}
            title="Show slide and block #ids"
            onClick={() => setShowIds(v => !v)}
          >
            IDs
          </button>

          <button
            type="button"
            className="deck-outline-pill-btn deck-outline-close-btn"
            aria-label="Return to slides"
            onClick={() => {
              dismissOutlineHover()
              onClose()
            }}
          >
            Slides ✕
          </button>
        </div>
      </header>

      <div
        className="deck-outline-scroll"
        onScroll={dismissOutlineHover}
      >
        <div className="deck-outline-column">
          {sourceState.loading && !sourceState.source ? (
            <div className="deck-outline-status" role="status">
              Loading deck outline…
            </div>
          ) : sourceState.error ? (
            <div className="deck-outline-status deck-outline-status--error" role="alert">
              {sourceState.error}
            </div>
          ) : (
            <>
              {depth >= 2 && outline.orphanSlides.map(slide => renderSlide(slide))}

              {outline.sections.map((sec, idx) => renderSection(sec, idx))}

              {outline.library.length > 0 && (
                <details
                  className="deck-outline-library-details"
                  open={outline.librarySlides.length <= 8}
                >
                  <summary className="deck-outline-library-summary">
                    Library / Unplaced ({outline.librarySlides.length} slide
                    {outline.librarySlides.length === 1 ? '' : 's'} — hidden from presentation)
                  </summary>
                  {outline.library.map((entry, idx) =>
                    entry.kind === 'section' ? (
                      <div key={`lib-sec-${entry.id}-${idx}`} className="deck-outline-section">
                        <div className="deck-outline-section-row">
                          <h2 className="deck-outline-section-heading">
                            <span
                              dangerouslySetInnerHTML={{
                                __html: renderOutlineRichHtml(entry.title, macros),
                              }}
                            />
                            <span className="deck-outline-badge deck-outline-badge--library">
                              Library section
                            </span>
                            {showIds && entry.id && (
                              <span className="deck-outline-badge deck-outline-badge--id">
                                #{entry.id}
                              </span>
                            )}
                          </h2>
                          <span className="deck-outline-section-count">
                            {entry.slides.length} slide{entry.slides.length === 1 ? '' : 's'}
                          </span>
                        </div>
                        {depth >= 2 && entry.slides.map(slide => renderSlide(slide))}
                      </div>
                    ) : (
                      renderSlide(entry)
                    ),
                  )}
                </details>
              )}
            </>
          )}
        </div>
      </div>

      {fallbackPreview && fallbackStyle && (
        <div
          className="deck-outline-fallback-preview"
          style={fallbackStyle}
          role="tooltip"
        >
          <div className="deck-outline-fallback-preview-head">
            <span
              dangerouslySetInnerHTML={{
                __html: renderOutlineRichHtml(fallbackPreview.slide.title, macros),
              }}
            />
            <span className="deck-outline-badge deck-outline-badge--id">
              L{fallbackPreview.focusItem?.sourceLine ?? fallbackPreview.slide.sourceLine}–
              {fallbackPreview.focusItem?.endLine ?? fallbackPreview.slide.endLine}
            </span>
          </div>
          {fallbackPreview.versionBadge && (
            <div style={{ marginBottom: 6 }}>
              <span className="deck-outline-readonly-badge">
                ({fallbackPreview.versionBadge})
              </span>
            </div>
          )}
          {fallbackPreview.focusItem ? (
            <div>
              {fallbackPreview.focusItem.tag && (
                <span className="deck-outline-badge deck-outline-badge--tag">
                  {fallbackPreview.focusItem.tag}
                </span>
              )}
              <span
                dangerouslySetInnerHTML={{
                  __html: renderOutlineRichHtml(fallbackPreview.focusItem.text, macros),
                }}
              />
            </div>
          ) : fallbackPreview.slide.items.length > 0 ? (
            <ul className="deck-outline-items" style={{ marginTop: 4 }}>
              {fallbackPreview.slide.items.slice(0, 4).map((it, i) => (
                <li key={i} className="deck-outline-item">
                  {it.tag && (
                    <span className="deck-outline-badge deck-outline-badge--tag">{it.tag}</span>
                  )}
                  <span
                    dangerouslySetInnerHTML={{
                      __html: renderOutlineRichHtml(it.text, macros),
                    }}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <div style={{ opacity: 0.65, fontStyle: 'italic' }}>Empty placeholder slide</div>
          )}
          {fallbackPreview.slide.backing.notePreview && (
            <div className="deck-outline-notes" style={{ marginLeft: 0, marginTop: 8 }}>
              <strong>Notes:</strong>{' '}
              <span
                dangerouslySetInnerHTML={{
                  __html: renderOutlineRichHtml(
                    fallbackPreview.slide.backing.notePreview,
                    macros,
                  ),
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
