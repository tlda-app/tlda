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
  formatEditableDeckOutline,
  formatEditableDeckOutlineEntry,
  parseDeckOutline,
  type DeckOutlineItem,
  type DeckOutlineSectionNode,
  type DeckOutlineSlideNode,
  type ParsedDeckOutline,
} from '../shared/deck-outline.mjs'
import {
  DeckOutlineEditPanel,
  type OutlineEditSession,
  type OutlineExternalSource,
  type OutlinePeekTarget,
} from './DeckOutlineEdit'
import { DeckOutlineDiffPanel, DeckOutlineLibraryPanel } from './DeckOutlineLibrary'
import { deckSlideHref, fetchDeckSource, parseOutlineSourceKey } from './deckOutlineSources'
import './DeckOutlineView.css'

export type OutlineDepth = 1 | 2 | 3 | 4 | 5

export type OutlineMode = 'read' | 'edit' | 'library' | 'diff'

const MODE_LABELS: Record<OutlineMode, string> = {
  read: 'Read',
  edit: 'Edit',
  library: 'Library',
  diff: 'Diff',
}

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
  const columnEl = targetEl.closest('.deck-outline-column, [data-outline-preview-column]')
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

/** A section heading is a slide of its own; give it the shape the slide previews take. */
function sectionAsSlide(sec: DeckOutlineSectionNode): DeckOutlineSlideNode {
  return {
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
  }
}

/** The slide (or section) and beat an outline id names: `<slide id>` or `<slide id>:<n>[:<m>…]`. */
function findOutlineEntry(outline: ParsedDeckOutline, id: string): { slide: DeckOutlineSlideNode; item?: DeckOutlineItem } | null {
  const [slideId, ...path] = id.split(':')
  const slides = [...outline.orphanSlides, ...outline.sections.flatMap(sec => sec.slides), ...outline.librarySlides]
  const slide = slides.find(s => s.id === slideId)
  if (!slide) {
    const sec = [...outline.sections, ...outline.library].find(entry => entry.kind === 'section' && entry.id === slideId)
    return sec && sec.kind === 'section' ? { slide: sectionAsSlide(sec) } : null
  }
  let items = slide.items
  let item: DeckOutlineItem | undefined
  for (const part of path) {
    item = items[Number(part) - 1]
    if (!item) break
    items = item.children || []
  }
  return { slide, item }
}

/**
 * Put an entry's lines into an editable outline: in place of the slide it
 * replaces, else after the slide it followed, else at the end of its section,
 * else at the end.
 */
function placeInDraft(draft: string, text: string, replaceId: string | null, anchor: { afterId: string | null; sectionId: string | null }): string {
  const lines = draft.replace(/\n+$/, '').split('\n')
  const block = text.replace(/\n+$/, '').split('\n')
  const headingFor = (id: string) => new RegExp(`^#{1,2}[ \\t].*\\{#${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s}])`)
  if (replaceId) {
    const at = lines.findIndex(line => headingFor(replaceId).test(line))
    if (at >= 0) {
      let end = at + 1
      while (end < lines.length && !/^#{1,2}[ \t]/.test(lines[end])) end++
      lines.splice(at, end - at, ...block, '')
      return `${lines.join('\n')}\n`
    }
  }
  if (anchor.afterId) {
    const at = lines.findIndex(line => /^##[ \t]/.test(line) && headingFor(anchor.afterId!).test(line))
    if (at >= 0) {
      let end = at + 1
      while (end < lines.length && !/^#{1,2}[ \t]/.test(lines[end])) end++
      lines.splice(end, 0, ...(lines[end - 1]?.trim() ? [''] : []), ...block, '')
      return `${lines.join('\n')}\n`
    }
  }
  const sectionId = anchor.sectionId
  if (sectionId) {
    const at = lines.findIndex(line => /^#[ \t]/.test(line) && headingFor(sectionId).test(line))
    if (at >= 0) {
      let end = at + 1
      while (end < lines.length && !/^#[ \t]/.test(lines[end])) end++
      lines.splice(end, 0, '', ...block, '')
      return `${lines.join('\n')}\n`
    }
  }
  return `${[...lines, '', ...block].join('\n')}\n`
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

  const [mode, setMode] = useState<OutlineMode>('read')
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

  // The live deck, for editing, the library and diffs. An edit session keeps
  // the source it was opened from, so a rebuild mid-edit does not move its base.
  const [notice, setNotice] = useState('')
  const [liveReload, setLiveReload] = useState(0)
  const [live, setLive] = useState<{ source: string; revision: string; error: string } | null>(null)
  // A commit comes back `submitted` before the deck's head moves to it (seconds
  // later; measured 7.8s on a local server). Until the live read shows that
  // revision the outline would regenerate from the deck as it was, so wait for
  // it, which is also how the outline learns the commit was accepted.
  const awaitRevisionRef = useRef<{ revision: string; attempts: number } | null>(null)
  const [awaitingRevision, setAwaitingRevision] = useState<string | null>(null)
  useEffect(() => {
    if (mode === 'read' || !doc.name || !sourceFile || PAGES_FROM !== 'store') return
    const abort = new AbortController()
    let retry: number | undefined
    fetchDeckSource(doc.name, sourceFile, null, abort.signal)
      .then(snapshot => {
        if (abort.signal.aborted) return
        const awaiting = awaitRevisionRef.current
        if (awaiting && snapshot.revision !== awaiting.revision && awaiting.attempts < 120) {
          awaiting.attempts++
          retry = window.setTimeout(() => setLiveReload(v => v + 1), 500)
          return
        }
        if (awaiting && snapshot.revision !== awaiting.revision) {
          setNotice(`The server took the commit as revision ${awaiting.revision.slice(0, 7)}, but a minute later the deck is still at ${snapshot.revision.slice(0, 7)}, so the commit has not been accepted. The outline shows the deck as the server reports it.`)
        } else if (awaiting) {
          setNotice(`Committed to the deck as revision ${awaiting.revision.slice(0, 7)}, and the deck now reports it. It is rebuilding; the outline is regenerated from it.`)
        }
        awaitRevisionRef.current = null
        setAwaitingRevision(null)
        setLive({ ...snapshot, error: '' })
      })
      .catch(err => { if (!abort.signal.aborted) setLive({ source: '', revision: '', error: err?.message || String(err) }) })
    return () => {
      abort.abort()
      if (retry) window.clearTimeout(retry)
    }
  }, [mode, doc.name, sourceFile, liveReload, sourceReload])
  const liveOutline = useMemo(() => (live?.source ? parseDeckOutline({ source: live.source, slides: slidesMeta, sourceFile }) : null), [live?.source, slidesMeta, sourceFile])

  const [editSession, setEditSession] = useState<OutlineEditSession | null>(null)
  const [externalSources, setExternalSources] = useState<Record<string, OutlineExternalSource>>({})
  const addExternalSource = useCallback((key: string, entry: OutlineExternalSource) => {
    setExternalSources(prev => (prev[key]?.source === entry.source && (prev[key]?.file || !entry.file) ? prev : { ...prev, [key]: { ...prev[key], ...entry, file: entry.file || prev[key]?.file || '' } }))
  }, [])
  const newSession = useCallback((snapshot: { source: string; revision: string }, atDepth: OutlineDepth, nonce = 0): OutlineEditSession => ({
    baseSource: snapshot.source,
    baseRevision: snapshot.revision,
    depth: atDepth,
    draft: formatEditableDeckOutline(snapshot.source, { depth: atDepth }),
    nonce,
  }), [])
  useEffect(() => {
    if (mode === 'edit' && !editSession && live && !live.error) setEditSession(newSession(live, depth))
  }, [mode, editSession, live, depth, newSession])
  const sessionPristine = editSession
    ? editSession.draft === formatEditableDeckOutline(editSession.baseSource, { depth: editSession.depth })
    : true
  // A pristine draft follows the depth control; an edited one holds its depth until committed or discarded.
  useEffect(() => {
    if (editSession && editSession.depth !== depth && sessionPristine) {
      setEditSession(newSession({ source: editSession.baseSource, revision: editSession.baseRevision }, depth, editSession.nonce + 1))
    }
  }, [depth, editSession, sessionPristine, newSession])
  const draftEdited = Boolean(editSession) && !sessionPristine
  const changeDepth = useCallback((next: OutlineDepth) => {
    if (mode === 'edit' && editSession && !sessionPristine && next !== editSession.depth) {
      setNotice(`This draft is at depth ${editSession.depth}. Commit it or start over before changing depth.`)
      return
    }
    setNotice('')
    onChangeDepth(next)
  }, [mode, editSession, sessionPristine, onChangeDepth])
  const setDraft = useCallback((draft: string) => {
    setEditSession(prev => (prev && prev.draft !== draft ? { ...prev, draft } : prev))
  }, [])
  const restartSession = useCallback(() => {
    setEditSession(null)
    setLive(null)
    setNotice('')
    setLiveReload(v => v + 1)
  }, [])
  const reloadLiveAfter = useCallback((revision: string | null) => {
    awaitRevisionRef.current = revision ? { revision, attempts: 0 } : null
    setAwaitingRevision(revision)
    setLive(null)
    setLiveReload(v => v + 1)
  }, [])
  const afterCommit = useCallback((revision: string | null) => {
    setNotice(revision ? '' : 'Committed to the deck. It is rebuilding; the outline is regenerated from it.')
    setEditSession(null)
    reloadLiveAfter(revision)
  }, [reloadLiveAfter])

  const hoverTokenRef = useRef(0)

  const dismissOutlineHover = useCallback(() => {
    hoverTokenRef.current += 1
    hideSlide()
    setFallbackPreview(null)
  }, [])

  // Keyboard handling: Escape closes; 1..5 switches depth
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Keys typed in the outline editor are the editor's.
      if ((event.target as HTMLElement | null)?.closest?.('.cm-editor')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismissOutlineHover()
        if (draftEdited) {
          setNotice('The outline draft has edits. Commit it, or press Start over, before closing the outline.')
          return
        }
        onClose()
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) return
      if (event.key >= '1' && event.key <= '5') {
        event.preventDefault()
        changeDepth(Number(event.key) as OutlineDepth)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, changeDepth, dismissOutlineHover, draftEdited])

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

  // `live` previews the live deck whatever version the Read view shows.
  const previewEntry = useCallback(
    (
      targetEl: HTMLElement,
      slide: DeckOutlineSlideNode,
      focusItem?: DeckOutlineItem,
      live = false,
    ) => {
      const token = ++hoverTokenRef.current
      const historical = !live && isHistoricalVersion
      const versionBadge = live ? undefined : activeVersionBadge || undefined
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

      if (!historical && !slide.library && canUseAnnotationViewer) {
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
                versionBadge,
              })
            }
          })
          return
        }
      }

      if (
        !live &&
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
              versionBadge,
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
        versionBadge,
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

  const handleHoverEnter = useCallback(
    (event: ReactMouseEvent<HTMLElement>, slide: DeckOutlineSlideNode, focusItem?: DeckOutlineItem) =>
      previewEntry(event.currentTarget, slide, focusItem),
    [previewEntry],
  )

  // Hover from the editor, the library or the drawer: an id in this deck, or
  // in the deck or version a `from=` / `rev=` line names.
  const peekTarget = useCallback(
    (anchor: HTMLElement, target: OutlinePeekTarget) => {
      if (target.key === null) {
        // The editor's ids name its own base; everywhere else, the live deck.
        const base = mode === 'edit' && editSession ? parseDeckOutline({ source: editSession.baseSource, slides: slidesMeta, sourceFile }) : liveOutline
        const found = base ? findOutlineEntry(base, target.id) : null
        if (found) previewEntry(anchor, found.slide, found.item, true)
        return
      }
      const token = ++hoverTokenRef.current
      const ext = externalSources[target.key]
      const { project, revision } = parseOutlineSourceKey(target.key, { project: doc.name })
      const extOutline = ext ? parseDeckOutline({ source: ext.source }) : null
      const found = extOutline ? findOutlineEntry(extOutline, target.id) : null
      const rectObj = anchor.getBoundingClientRect()
      const fallbackRect = { left: rectObj.left, top: rectObj.top, right: rectObj.right, bottom: rectObj.bottom, width: rectObj.width, height: rectObj.height }
      const badge = `${project}${revision ? ` @ ${revision.replace(/^build-/, 'build ').slice(0, 13)}` : ' (live)'}`
      const showCard = () => {
        if (found && hoverTokenRef.current === token) {
          setFallbackPreview({ slide: found.slide, focusItem: found.item, rect: fallbackRect, versionBadge: badge })
        }
      }
      const file = project === doc.name ? sourceFile : ext?.file
      const rendered = !revision || revision.startsWith('build-')
      if (!rendered || !file || found?.slide.library) {
        hideSlide()
        showCard()
        return
      }
      const slideId = target.id.split(':')[0]
      setFallbackPreview(null)
      void showAnySlidePreview(
        deckSlideHref(project, file, slideId, revision),
        computeOutlinePreviewAnchorRect(anchor, { w: 640, h: 360 }),
        'deck-outline',
        () => hoverTokenRef.current === token,
      ).then(opened => { if (!opened) showCard() })
    },
    [mode, editSession, slidesMeta, sourceFile, liveOutline, previewEntry, externalSources, doc.name],
  )
  const endPeek = useCallback((event?: MouseEvent) => {
    hoverTokenRef.current += 1
    if (event) hideSlideUnlessIntoViewer(event)
    else hideSlide()
    setFallbackPreview(null)
  }, [])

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

  // How an outline line names the version the Read view shows, for copies.
  const versionProvenanceKey = useMemo(() => {
    if (versionKey.startsWith('shadow:')) return `@build-${versionKey.slice('shadow:'.length)}`
    if (versionKey.startsWith('source:')) return `@${versionKey.slice('source:'.length)}`
    if (versionKey === 'rendered' && renderedRevision) return `@${renderedRevision}`
    return null
  }, [versionKey, renderedRevision])
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copySlice = useCallback((id: string) => {
    if (!sourceState.source || !versionProvenanceKey) return
    const text = formatEditableDeckOutlineEntry(sourceState.source, id, { depth: Math.max(depth, 2), from: versionProvenanceKey })
    if (!text) return
    addExternalSource(versionProvenanceKey, {
      source: sourceState.source,
      project: doc.name,
      file: sourceFile,
      revision: versionProvenanceKey.slice(1),
    })
    void navigator.clipboard?.writeText(text).then(
      () => { setCopiedId(id); window.setTimeout(() => setCopiedId(c => (c === id ? null : c)), 1600) },
      () => setNotice('The browser refused clipboard access; select the entry in Edit mode instead.'),
    )
  }, [sourceState.source, versionProvenanceKey, depth, addExternalSource, doc.name, sourceFile])
  const renderCopyButton = (id: string, label: string) =>
    versionProvenanceKey ? (
      <button
        type="button"
        className="deck-outline-jump-btn"
        title={`Copy this entry's outline lines, stamped with this version, to paste into an outline draft`}
        aria-label={`Copy slice: ${label}`}
        onClick={e => {
          e.stopPropagation()
          copySlice(id)
        }}
      >
        {copiedId === id ? 'Copied' : 'Copy slice'}
      </button>
    ) : null

  const restoreToDraft = useCallback((text: string, replaceId: string | null, anchor: { afterId: string | null; sectionId: string | null }) => {
    const base = editSession ?? (live && !live.error ? newSession(live, depth) : null)
    if (!base) {
      setNotice('The live deck has not loaded yet; try again in a moment.')
      return
    }
    if (versionProvenanceKey && sourceState.source) {
      addExternalSource(versionProvenanceKey, { source: sourceState.source, project: doc.name, file: sourceFile, revision: versionProvenanceKey.slice(1) })
    }
    setEditSession({ ...base, draft: placeInDraft(base.draft, text, replaceId, anchor), nonce: base.nonce + 1 })
    setMode('edit')
  }, [editSession, live, newSession, depth, versionProvenanceKey, sourceState.source, addExternalSource, doc.name, sourceFile])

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
            {renderCopyButton(slide.id, slide.title)}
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
            {renderCopyButton(sec.id, sec.title)}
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
            {activeVersionBadge && (mode === 'read' || mode === 'diff') && (
              <span className="deck-outline-readonly-badge">({activeVersionBadge})</span>
            )}
            {(mode === 'edit' || mode === 'library') && (
              <span className="deck-outline-readonly-badge deck-outline-live-badge">live deck</span>
            )}
          </div>
        </div>

        <div className="deck-outline-controls">
          <div className="deck-outline-depth-group" role="group" aria-label="Outline mode">
            {(['read', 'edit', 'library', 'diff'] as OutlineMode[]).map(m => (
              <button
                key={m}
                type="button"
                className={`deck-outline-depth-btn deck-outline-depth-btn--wide${mode === m ? ' deck-outline-depth-btn--active' : ''}`}
                aria-pressed={mode === m}
                onClick={() => {
                  dismissOutlineHover()
                  setMode(m)
                }}
              >
                {MODE_LABELS[m]}
              </button>
            ))}
          </div>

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
                onClick={() => changeDepth(d)}
              >
                {d}
              </button>
            ))}
            <span className="deck-outline-depth-desc">{DEPTH_LABELS[depth]}</span>
          </div>

          <select
            className="deck-outline-select"
            aria-label="Outline version"
            disabled={mode === 'edit' || mode === 'library'}
            title={mode === 'edit' || mode === 'library' ? 'Editing and the library work on the live deck' : undefined}
            value={mode === 'edit' || mode === 'library' ? 'current' : versionKey}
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

          {mode === 'read' && (<>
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
          </>)}

          <button
            type="button"
            className="deck-outline-pill-btn deck-outline-close-btn"
            aria-label="Return to slides"
            onClick={() => {
              dismissOutlineHover()
              if (draftEdited && !window.confirm('Discard the edited outline draft and return to the slides?')) return
              onClose()
            }}
          >
            Slides ✕
          </button>
        </div>
      </header>

      {notice && (
        <div className="deck-outline-notice" role="status">
          {notice}
          <button type="button" className="deck-outline-pill-btn" aria-label="Dismiss" onClick={() => setNotice('')}>✕</button>
        </div>
      )}

      {mode !== 'read' && (
        <div className="deck-outline-workspace" onScroll={dismissOutlineHover}>
          {PAGES_FROM !== 'store' ? (
            <div className="deck-outline-status deck-outline-status--error">Deck source is unavailable outside store mode.</div>
          ) : live?.error ? (
            <div className="deck-outline-status deck-outline-status--error" role="alert">{live.error}</div>
          ) : !live ? (
            <div className="deck-outline-status" role="status">
              {awaitingRevision
                ? `Committed as revision ${awaitingRevision.slice(0, 7)}; waiting for the deck to accept it…`
                : 'Loading the live deck…'}
            </div>
          ) : mode === 'edit' ? (
            editSession ? (
              <DeckOutlineEditPanel
                key={`${editSession.baseRevision}:${editSession.depth}`}
                projectName={doc.name}
                sourceFile={sourceFile}
                session={editSession}
                setDraft={setDraft}
                onRestart={restartSession}
                onCommitted={afterCommit}
                externalSources={externalSources}
                addExternalSource={addExternalSource}
                peek={peekTarget}
                endPeek={endPeek}
                renderRich={text => renderOutlineRichHtml(text, macros)}
              />
            ) : (
              <div className="deck-outline-status" role="status">Preparing the outline draft…</div>
            )
          ) : mode === 'library' ? (
            <DeckOutlineLibraryPanel
              projectName={doc.name}
              sourceFile={sourceFile}
              live={live}
              onCommitted={reloadLiveAfter}
              peek={peekTarget}
              endPeek={endPeek}
              renderRich={text => renderOutlineRichHtml(text, macros)}
            />
          ) : (
            <DeckOutlineDiffPanel
              versionLabel={activeVersionBadge}
              versionSource={versionKey !== 'current' && !sourceState.loading && !sourceState.error ? sourceState.source : null}
              versionKey={versionProvenanceKey}
              liveSource={live.source}
              depth={depth}
              onRestore={restoreToDraft}
              renderRich={text => renderOutlineRichHtml(text, macros)}
            />
          )}
        </div>
      )}

      <div
        className="deck-outline-scroll"
        hidden={mode !== 'read'}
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
