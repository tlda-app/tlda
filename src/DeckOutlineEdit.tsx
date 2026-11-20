import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { EditorView } from '@codemirror/view'
import type { MergeView } from '@codemirror/merge'
import {
  commitDeckOutlineSource,
  deckOutlineExternalRefs,
  formatEditableDeckOutlineEntry,
  parseDeckOutline,
  previewDeckOutlineEdits,
  type DeckOutlineEditResult,
  type DeckOutlineSlideNode,
} from '../shared/deck-outline.mjs'
import { getDeviceId, getHumanId } from './fleet/fleet-data.mjs'
import { resolveBrowserEditorActor } from '../shared/browser-editor-actor.mjs'
import { fetchShadowVersions, fetchSourceRevisions, type ShadowVersion } from './historyStore'
import { lazyModule, useLazyModule } from './lazyModule'
import { getVimMode, subscribeVimMode } from './vimMode'
import {
  deckSourceCommitUrl,
  fetchDeckSource,
  fetchOutlineSourceKey,
  listDeckProjects,
  type DeckProjectSummary,
} from './deckOutlineSources'
import type { OutlineDepth } from './DeckOutlineView'

const outlineEditorModule = lazyModule(() => import('./deckOutlineCodeMirror'))

export interface OutlineEditSession {
  baseSource: string
  baseRevision: string
  depth: OutlineDepth
  draft: string
  /** Bumped when the draft is replaced from outside the editor. */
  nonce: number
}

export interface OutlineExternalSource {
  source: string
  project: string
  file: string
  revision: string | null
}

/** What an outline line or a drawer row stands for, for a hover preview. */
export interface OutlinePeekTarget {
  /** Provenance key (`proj@rev`, `proj`, `@rev`), or null for the deck being edited. */
  key: string | null
  id: string
}

interface EditPanelProps {
  projectName: string
  sourceFile: string
  session: OutlineEditSession
  setDraft: (draft: string) => void
  onRestart: () => void
  onCommitted: (revision: string | null) => void
  externalSources: Record<string, OutlineExternalSource>
  addExternalSource: (key: string, entry: OutlineExternalSource) => void
  peek: (anchor: HTMLElement, target: OutlinePeekTarget) => void
  endPeek: (event?: MouseEvent) => void
  renderRich: (text: string) => string
}

type CommitState =
  | { kind: 'idle' }
  | { kind: 'committing' }
  | { kind: 'done'; revision: string | null }
  | { kind: 'stale'; message: string }
  | { kind: 'error'; message: string }

function lineTarget(lineText: string): OutlinePeekTarget | null {
  const token = lineText.match(/\{([^{}]*)\}[ \t]*$/)?.[1]
  if (!token) return null
  const id = token.match(/(?:^|\s)#([^\s.#=}]+)/)?.[1]
  if (!id) return null
  const from = token.match(/(?:^|\s)from=([^\s}]+)/)?.[1]
  const rev = token.match(/(?:^|\s)rev=([^\s}]+)/)?.[1]
  return { key: from ? from : rev ? `@${rev}` : null, id }
}

/** Insert `text` before the first heading after the cursor (or at the end). */
function insertBeforeNextHeading(view: EditorView, text: string) {
  const doc = view.state.doc
  const cursorLine = doc.lineAt(view.state.selection.main.head).number
  let at = doc.length
  for (let n = cursorLine + 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    if (/^#{1,2}[ \t]/.test(line.text)) {
      at = line.from
      break
    }
  }
  const before = at > 0 && doc.sliceString(at - 1, at) !== '\n' ? '\n' : ''
  const insert = `${before}${text.endsWith('\n') ? text : `${text}\n`}${at < doc.length ? '\n' : ''}`
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + before.length } })
  view.focus()
}

export function DeckOutlineEditPanel({
  projectName,
  sourceFile,
  session,
  setDraft,
  onRestart,
  onCommitted,
  externalSources,
  addExternalSource,
  peek,
  endPeek,
  renderRich,
}: EditPanelProps) {
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  const { mod, error: loadError } = useLazyModule(outlineEditorModule)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const draftRef = useRef(session.draft)
  draftRef.current = session.draft
  const peekRef = useRef(peek)
  peekRef.current = peek
  const endPeekRef = useRef(endPeek)
  endPeekRef.current = endPeek

  // One editor per session, depth and Vim setting; the draft lives in the parent.
  useEffect(() => {
    if (!mod || !hostRef.current) return
    const view = mod.createOutlineEditor(hostRef.current, {
      doc: draftRef.current,
      useVim,
      onChange: doc => setDraft(doc),
      onPeek: (lineText, anchor) => {
        const target = lineTarget(lineText)
        if (target) peekRef.current(anchor, target)
      },
      onPeekEnd: event => endPeekRef.current(event),
    })
    viewRef.current = view
    view.focus()
    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [mod, useVim, session.baseRevision, session.depth, setDraft])

  // A draft replaced from outside (Restore to draft, Insert from the drawer).
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current !== draftRef.current) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: draftRef.current } })
    }
  }, [session.nonce])

  const [keepRemovedAsLibrary, setKeepRemovedAsLibrary] = useState(false)
  const [allowLockedEdit, setAllowLockedEdit] = useState(false)
  const [preview, setPreview] = useState<{ draft: string; result: DeckOutlineEditResult } | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [commit, setCommit] = useState<CommitState>({ kind: 'idle' })
  const [drawerOpen, setDrawerOpen] = useState(false)

  const externalSourceMap = useMemo(
    () => Object.fromEntries(Object.entries(externalSources).map(([key, entry]) => [key, entry.source])),
    [externalSources],
  )

  const runPreview = useCallback(async (opts?: { keep?: boolean; allow?: boolean }) => {
    const draft = draftRef.current
    setPreviewBusy(true)
    setPreviewError('')
    setCommit({ kind: 'idle' })
    try {
      const sources = { ...externalSourceMap }
      for (const ref of deckOutlineExternalRefs(draft)) {
        if (sources[ref.key] !== undefined) continue
        const source = await fetchOutlineSourceKey(ref.key, { project: projectName, sourceFile })
        sources[ref.key] = source
        addExternalSource(ref.key, {
          source,
          project: ref.project || projectName,
          file: ref.project && ref.project !== projectName ? '' : sourceFile,
          revision: ref.revision,
        })
      }
      const result = previewDeckOutlineEdits({
        baseSource: session.baseSource,
        editedOutlineMarkdown: draft,
        depth: session.depth,
        externalSources: sources,
        keepRemovedAsLibrary: opts?.keep ?? keepRemovedAsLibrary,
        allowLockedEdit: opts?.allow ?? allowLockedEdit,
      })
      setPreview({ draft, result })
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err))
      setPreview(null)
    } finally {
      setPreviewBusy(false)
    }
  }, [externalSourceMap, projectName, sourceFile, addExternalSource, session.baseSource, session.depth, keepRemovedAsLibrary, allowLockedEdit])

  const previewCurrent = preview !== null && preview.draft === session.draft
  const result = preview?.result ?? null
  const canCommit = previewCurrent && result?.ok && result.nextSource !== null && !result.summary?.unchanged && commit.kind !== 'committing'

  const runCommit = useCallback(async () => {
    if (!preview?.result.ok || preview.result.nextSource === null) return
    setCommit({ kind: 'committing' })
    try {
      const outcome = await commitDeckOutlineSource({
        url: deckSourceCommitUrl(projectName),
        file: sourceFile,
        expectedRevision: session.baseRevision,
        nextSource: preview.result.nextSource,
        editedBy: resolveBrowserEditorActor({
          search: typeof window !== 'undefined' ? window.location.search : '',
          fallback: getHumanId() || getDeviceId() || 'deck-outline',
        }),
      })
      if (outcome.ok) {
        setCommit({ kind: 'done', revision: outcome.revision ?? null })
        onCommitted(outcome.revision ?? null)
      } else if (outcome.stale) {
        setCommit({
          kind: 'stale',
          message: `The deck changed after this outline was opened (opened at ${session.baseRevision.slice(0, 7)}, the deck is now at ${String(outcome.currentRevision || 'an unknown revision').slice(0, 7)}). Nothing was written. Your draft is still here to copy from; start over to edit the current deck.`,
        })
      } else {
        setCommit({ kind: 'error', message: `The commit was refused: ${outcome.error}. Nothing was written.` })
      }
    } catch (err) {
      setCommit({ kind: 'error', message: `The commit did not reach the server: ${err instanceof Error ? err.message : String(err)}. Nothing was written.` })
    }
  }, [preview, projectName, sourceFile, session.baseRevision, onCommitted])

  const insertText = useCallback((text: string) => {
    const view = viewRef.current
    if (view) insertBeforeNextHeading(view, text)
    else setDraft(`${draftRef.current.replace(/\n*$/, '\n\n')}${text}`)
  }, [setDraft])

  const appendText = useCallback((text: string) => {
    const view = viewRef.current
    const draft = view ? view.state.doc.toString() : draftRef.current
    const next = `${draft.replace(/\n*$/, '\n\n')}${text}`
    if (view) view.dispatch({ changes: { from: 0, to: draft.length, insert: next } })
    else setDraft(next)
  }, [setDraft])

  return (
    <div className="deck-outline-edit">
      <div className="deck-outline-edit-main" data-outline-preview-column>
        <div className="deck-outline-edit-toolbar">
          <span className="deck-outline-edit-hint">
            Editing a draft of the outline at depth {session.depth}. The deck is not changed until you preview and commit.
          </span>
          <button type="button" className={`deck-outline-pill-btn${drawerOpen ? ' deck-outline-pill-btn--active' : ''}`} aria-pressed={drawerOpen} onClick={() => setDrawerOpen(v => !v)}>
            From deck / version…
          </button>
          <button type="button" className="deck-outline-pill-btn" onClick={onRestart} title="Discard this draft and regenerate the outline from the current deck">
            Start over
          </button>
          <button type="button" className="deck-outline-pill-btn deck-outline-pill-btn--primary" disabled={previewBusy} onClick={() => void runPreview()}>
            {previewBusy ? 'Previewing…' : 'Preview'}
          </button>
        </div>
        <div className="deck-outline-editor-host" ref={hostRef}>
          {!mod && !loadError && <div className="deck-outline-status">Loading the outline editor…</div>}
          {loadError && <div className="deck-outline-status deck-outline-status--error">The outline editor did not load: {loadError}</div>}
        </div>
      </div>

      {(drawerOpen || preview || previewError) && (
        <aside className="deck-outline-edit-side">
          {drawerOpen && (
            <OutlineSourceDrawer
              projectName={projectName}
              sourceFile={sourceFile}
              depth={session.depth}
              addExternalSource={addExternalSource}
              onInsert={insertText}
              onAddToLibrary={appendText}
              peek={peek}
              endPeek={endPeek}
              renderRich={renderRich}
              onClose={() => setDrawerOpen(false)}
            />
          )}
          {previewError && (
            <div className="deck-outline-status deck-outline-status--error" role="alert">
              Preview failed: {previewError}
            </div>
          )}
          {result && (
            <OutlinePreview
              result={result}
              baseSource={session.baseSource}
              stale={!previewCurrent}
              keepRemovedAsLibrary={keepRemovedAsLibrary}
              allowLockedEdit={allowLockedEdit}
              onKeepRemoved={value => {
                setKeepRemovedAsLibrary(value)
                void runPreview({ keep: value })
              }}
              onAllowLocked={value => {
                setAllowLockedEdit(value)
                void runPreview({ allow: value })
              }}
              canCommit={Boolean(canCommit)}
              commit={commit}
              onCommit={() => void runCommit()}
              onRestart={onRestart}
              renderRich={renderRich}
            />
          )}
        </aside>
      )}
    </div>
  )
}

function SummaryList({ title, items, renderRich }: { title: string; items: string[]; renderRich: (text: string) => string }) {
  if (!items.length) return null
  return (
    <div className="deck-outline-preview-group">
      <div className="deck-outline-preview-group-title">{title} ({items.length})</div>
      <ul>
        {items.map((text, i) => <li key={i} dangerouslySetInnerHTML={{ __html: renderRich(text) }} />)}
      </ul>
    </div>
  )
}

function OutlinePreview({
  result,
  baseSource,
  stale,
  keepRemovedAsLibrary,
  allowLockedEdit,
  onKeepRemoved,
  onAllowLocked,
  canCommit,
  commit,
  onCommit,
  onRestart,
  renderRich,
}: {
  result: DeckOutlineEditResult
  baseSource: string
  stale: boolean
  keepRemovedAsLibrary: boolean
  allowLockedEdit: boolean
  onKeepRemoved: (value: boolean) => void
  onAllowLocked: (value: boolean) => void
  canCommit: boolean
  commit: CommitState
  onCommit: () => void
  onRestart: () => void
  renderRich: (text: string) => string
}) {
  const { mod } = useLazyModule(outlineEditorModule)
  const diffHostRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!mod || !diffHostRef.current || result.nextSource === null) return
    const merge: MergeView = mod.createReadOnlyMerge(diffHostRef.current, baseSource, result.nextSource)
    return () => merge.destroy()
  }, [mod, baseSource, result.nextSource])

  const s = result.summary
  const quote = (t: string) => `“${t}”`
  return (
    <section className="deck-outline-preview" aria-label="Outline commit preview">
      <div className="deck-outline-preview-head">
        <strong>Preview</strong>
        {stale && <span className="deck-outline-badge deck-outline-badge--empty">The draft changed since this preview; preview again to commit it.</span>}
      </div>

      {result.errors.length > 0 && (
        <div className="deck-outline-status deck-outline-status--error" role="alert">
          <strong>This outline can’t be applied:</strong>
          <ul>{result.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
        </div>
      )}

      {result.lockViolations.length > 0 && (
        <div className="deck-outline-preview-locked" role="alert">
          <strong>Locked content would change.</strong> Locked slides and sections can be moved but not changed.
          <ul>{result.lockViolations.map(v => <li key={v.id}>{`Locked ${v.kind} ${quote(v.title)}: ${v.reason}.`}</li>)}</ul>
          <label className="deck-outline-check">
            <input type="checkbox" checked={allowLockedEdit} onChange={e => onAllowLocked(e.target.checked)} />
            Change it anyway (a person’s override; agents can’t do this)
          </label>
        </div>
      )}

      {s && (
        <>
          {s.unchanged && <div className="deck-outline-status">The outline describes the deck as it is; there is nothing to commit.</div>}
          <SummaryList title="Moved" items={s.moved.map(m => `${quote(m.title)}: from ${quote(m.from)} to ${quote(m.to)}`)} renderRich={renderRich} />
          <SummaryList title="Reordered within" items={s.reordered.map(r => quote(r.title))} renderRich={renderRich} />
          <SummaryList title="Retitled" items={s.renamed.map(r => `${quote(r.from)} → ${quote(r.to)}`)} renderRich={renderRich} />
          <SummaryList title="Beat text changed" items={s.textEdits.map(t => `${quote(t.from)} → ${quote(t.to)}`)} renderRich={renderRich} />
          <SummaryList title="Added" items={s.added.map(a => `${a.kind === 'item' ? 'beat' : a.kind} ${quote(a.title)}`)} renderRich={renderRich} />
          <SummaryList
            title="Copied in"
            items={s.imported.map(i => `${i.kind} ${quote(i.title)} ${i.from}${i.newId !== i.id ? `, renamed #${i.id} → #${i.newId}` : ''}`)}
            renderRich={renderRich}
          />
          <SummaryList title="Placed / unplaced" items={s.libraryChanged.map(l => `${quote(l.title)} ${l.library ? 'moved to the library' : 'placed in the deck'}`)} renderRich={renderRich} />
          <SummaryList title="Lock changed" items={s.lockChanged.map(l => `${quote(l.title)} ${l.locked ? 'locked' : 'unlocked'}`)} renderRich={renderRich} />
          {s.removed.length > 0 && (
            <div className="deck-outline-preview-group deck-outline-preview-group--removed">
              <div className="deck-outline-preview-group-title">Left out of the outline ({s.removed.length})</div>
              <ul>{s.removed.map(r => <li key={r.id} dangerouslySetInnerHTML={{ __html: renderRich(`${r.kind === 'item' ? 'beat' : r.kind} ${quote(r.title)} — ${r.keptInLibrary ? 'kept as .library' : 'deleted'}`) }} />)}</ul>
              {s.removed.some(r => r.kind !== 'item') && (
                <label className="deck-outline-check">
                  <input type="checkbox" checked={keepRemovedAsLibrary} onChange={e => onKeepRemoved(e.target.checked)} />
                  Keep left-out slides as <code>.library</code> instead of deleting them
                </label>
              )}
            </div>
          )}
          <SummaryList title="Empty (no material yet)" items={s.empty.map(e => `${quote(e.title)}${e.library ? ' (library)' : ''}`)} renderRich={renderRich} />
        </>
      )}
      {result.warnings.length > 0 && (
        <div className="deck-outline-preview-group">
          <div className="deck-outline-preview-group-title">Notes ({result.warnings.length})</div>
          <ul>{result.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </div>
      )}

      {result.nextSource !== null && !s?.unchanged && (
        <div className="deck-outline-preview-diff">
          <div className="deck-outline-preview-group-title">Deck source: current (left) and after commit (right)</div>
          <div className="deck-outline-diff-host" ref={diffHostRef} />
        </div>
      )}

      <div className="deck-outline-preview-actions">
        {commit.kind === 'stale' ? (
          <>
            <div className="deck-outline-status deck-outline-status--error" role="alert">{commit.message}</div>
            <button type="button" className="deck-outline-pill-btn" onClick={onRestart}>Start over from the current deck</button>
          </>
        ) : commit.kind === 'error' ? (
          <div className="deck-outline-status deck-outline-status--error" role="alert">{commit.message}</div>
        ) : commit.kind === 'done' ? (
          <div className="deck-outline-status" role="status">
            Committed{commit.revision ? ` as revision ${commit.revision.slice(0, 7)}` : ''}. The deck is rebuilding.
          </div>
        ) : null}
        <button type="button" className="deck-outline-pill-btn deck-outline-pill-btn--primary" disabled={!canCommit} onClick={onCommit}>
          {commit.kind === 'committing' ? 'Committing…' : 'Commit to deck'}
        </button>
      </div>
    </section>
  )
}

interface DrawerVersion {
  value: string
  label: string
}

function OutlineSourceDrawer({
  projectName,
  sourceFile,
  depth,
  addExternalSource,
  onInsert,
  onAddToLibrary,
  peek,
  endPeek,
  renderRich,
  onClose,
}: {
  projectName: string
  sourceFile: string
  depth: OutlineDepth
  addExternalSource: (key: string, entry: OutlineExternalSource) => void
  onInsert: (text: string) => void
  onAddToLibrary: (text: string) => void
  peek: (anchor: HTMLElement, target: OutlinePeekTarget) => void
  endPeek: (event?: MouseEvent) => void
  renderRich: (text: string) => string
  onClose: () => void
}) {
  const [decks, setDecks] = useState<DeckProjectSummary[]>([])
  const [deckError, setDeckError] = useState('')
  const [project, setProject] = useState(projectName)
  const [versions, setVersions] = useState<DrawerVersion[]>([])
  const [version, setVersion] = useState('')
  const [loaded, setLoaded] = useState<{ key: string | null; source: string; file: string } | null>(null)
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    const abort = new AbortController()
    listDeckProjects(abort.signal)
      .then(list => setDecks(list))
      .catch(err => { if (!abort.signal.aborted) setDeckError(err.message) })
    return () => abort.abort()
  }, [])

  const file = project === projectName ? sourceFile : (decks.find(d => d.name === project)?.mainFile || '')

  useEffect(() => {
    let alive = true
    setVersions([])
    void Promise.all([
      fetchShadowVersions(project, 30).catch(() => [] as ShadowVersion[]),
      fetchSourceRevisions(project, 30).catch(() => [] as ShadowVersion[]),
    ]).then(([builds, revisions]) => {
      if (!alive) return
      const when = (ts?: number) => {
        if (!ts) return ''
        const d = new Date(ts < 1e12 ? ts * 1000 : ts)
        return Number.isNaN(d.getTime()) ? '' : ` · ${d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
      }
      setVersions([
        ...builds.map(v => ({ value: `build-${v.hash}`, label: `build ${v.hash.slice(0, 7)}${when(v.timestamp)}` })),
        ...revisions.map(v => ({ value: v.hash, label: `rev ${v.hash.slice(0, 7)}${when(v.timestamp)}` })),
      ])
    })
    return () => { alive = false }
  }, [project])

  const sameLiveDeck = project === projectName && !version
  const key = sameLiveDeck ? null : project === projectName ? `@${version}` : version ? `${project}@${version}` : project

  useEffect(() => {
    if (!file) return
    const abort = new AbortController()
    setLoaded(null)
    setLoadError('')
    fetchDeckSource(project, file, version || null, abort.signal)
      .then(snapshot => {
        setLoaded({ key, source: snapshot.source, file })
        if (key) addExternalSource(key, { source: snapshot.source, project, file, revision: version || null })
      })
      .catch(err => { if (!abort.signal.aborted) setLoadError(err.message) })
    return () => abort.abort()
  }, [project, file, version, key, addExternalSource])

  const outline = useMemo(() => (loaded ? parseDeckOutline({ source: loaded.source }) : null), [loaded])
  const entries = useMemo(() => {
    if (!outline) return [] as Array<{ kind: 'section' | 'slide'; id: string; title: string; library: boolean; locked: boolean; slide?: DeckOutlineSlideNode }>
    const out: Array<{ kind: 'section' | 'slide'; id: string; title: string; library: boolean; locked: boolean; slide?: DeckOutlineSlideNode }> = []
    const seen = new Set<string>()
    const sections = [...outline.sections, ...outline.library.filter(e => e.kind === 'section')].sort((a, b) => a.sourceLine - b.sourceLine)
    const slides = [...outline.orphanSlides, ...outline.sections.flatMap(s => s.slides), ...outline.librarySlides]
      .filter(s => !seen.has(s.id) && seen.add(s.id))
    const rows = [
      ...sections.map(s => ({ line: s.sourceLine, row: { kind: 'section' as const, id: s.id, title: s.title, library: s.library, locked: s.locked } })),
      ...slides.map(s => ({ line: s.sourceLine, row: { kind: 'slide' as const, id: s.id, title: s.title, library: s.library, locked: s.locked, slide: s } })),
    ].sort((a, b) => a.line - b.line)
    for (const { row } of rows) out.push(row)
    return out
  }, [outline])

  const entryText = (id: string, library: boolean) =>
    loaded ? formatEditableDeckOutlineEntry(loaded.source, id, { depth, from: loaded.key, library }) : null

  return (
    <section className="deck-outline-drawer" aria-label="Copy from a deck or version">
      <div className="deck-outline-preview-head">
        <strong>From deck / version</strong>
        <button type="button" className="deck-outline-pill-btn" onClick={onClose} aria-label="Close the deck and version picker">✕</button>
      </div>
      <div className="deck-outline-drawer-pickers">
        <select className="deck-outline-select" aria-label="Deck" value={project} onChange={e => { setProject(e.target.value); setVersion('') }}>
          <option value={projectName}>{projectName} (this deck)</option>
          {decks.filter(d => d.name !== projectName).map(d => <option key={d.name} value={d.name}>{d.name}</option>)}
        </select>
        <select className="deck-outline-select" aria-label="Version" value={version} onChange={e => setVersion(e.target.value)}>
          <option value="">Live source</option>
          {versions.map(v => <option key={v.value} value={v.value}>{v.label}</option>)}
        </select>
      </div>
      {deckError && <div className="deck-outline-status deck-outline-status--error">Deck list: {deckError}</div>}
      {sameLiveDeck && (
        <div className="deck-outline-status">This is the deck you are editing; its entries are already in the outline. Pick a version or another deck to copy from.</div>
      )}
      {loadError && <div className="deck-outline-status deck-outline-status--error">{loadError}</div>}
      {!loaded && !loadError && file && <div className="deck-outline-status">Loading…</div>}
      {loaded && !sameLiveDeck && (
        <ul className="deck-outline-drawer-list">
          {entries.map(entry => (
            <li
              key={`${entry.kind}:${entry.id}`}
              className={`deck-outline-drawer-row deck-outline-drawer-row--${entry.kind}`}
              onMouseEnter={e => entry.kind === 'slide' && peek(e.currentTarget, { key: loaded.key, id: entry.id })}
              onMouseLeave={e => endPeek(e.nativeEvent)}
            >
              <span className="deck-outline-drawer-title" dangerouslySetInnerHTML={{ __html: renderRich(entry.title) }} />
              {entry.library && <span className="deck-outline-badge deck-outline-badge--library">Library</span>}
              {entry.locked && <span className="deck-outline-badge deck-outline-badge--locked">Locked</span>}
              <span className="deck-outline-drawer-actions">
                <button type="button" className="deck-outline-jump-btn" onClick={() => { const t = entryText(entry.id, false); if (t) onInsert(t) }}>
                  Insert into outline
                </button>
                {entry.kind === 'slide' && (
                  <button type="button" className="deck-outline-jump-btn" onClick={() => { const t = entryText(entry.id, true); if (t) onAddToLibrary(t) }}>
                    Add to .library
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
