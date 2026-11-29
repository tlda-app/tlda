/**
 * OutlineShape — a dedicated canvas shape for the move-only outline.
 *
 * Prototype (2026-06-06). Renders the id-tagged token outline
 * (GET /:doc/outline-model?slug) as a plain markdown bullet list whose
 * STRUCTURE carries handles: little up/down arrows and a drag grip reorder
 * rows; a + inserts a [NEW] candidate; a × marks a row deleted. The canonical
 * representation is exactly the pandoc-ish markdown-with-labels the agent edits
 * over MCP (`- [l3] body`, indent = level), shown live in the "md" view.
 *
 * The shape never rewrites a token's prose (the D12 move-only boundary): existing
 * rows round-trip their original line verbatim, so POST /:doc/outline-apply only
 * ever sees reorder / insert / delete. Promote/demote (re-leveling) is display
 * only for now — the model's apply path doesn't round-trip level yet (see report).
 */
import { BaseBoxShapeUtil, HTMLContainer, stopEventPropagation } from 'tldraw'
import { useEffect, useRef, useState, useCallback } from 'react'
import { outlineProps } from '../../shared/shapes/outline-schema.mjs'

type Row = {
  key: string          // stable react key
  id: string | null    // token id (lN) or null for a new candidate
  level: number        // indent depth (display only for now)
  kind: 'clause' | 'label' | 'display'
  body: string         // display text (tag stripped)
  raw: string          // original md line, round-tripped verbatim for existing tokens
  newText: string      // editable text for inserted candidates
  deleted: boolean
}

let rowSeq = 0
const nextKey = () => `r${++rowSeq}`

function parseOutlineMd(md: string): Row[] {
  const rows: Row[] = []
  for (const raw of md.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const m = line.match(/^(\s*)-\s+\[([A-Za-z0-9]+)\]\s?(.*)$/)
    if (!m) continue
    const level = Math.round(m[1].length / 2)
    let rest = m[3]
    let kind: Row['kind'] = 'clause'
    if (/^¶\s*/.test(rest)) { kind = 'label'; rest = rest.replace(/^¶\s*/, '') }
    else if (/^⟦display⟧\s*/.test(rest)) { kind = 'display'; rest = rest.replace(/^⟦display⟧\s*/, '') }
    rows.push({ key: nextKey(), id: m[2], level, kind, body: rest, raw: line, newText: '', deleted: false })
  }
  return rows
}

// Emit the canonical pandoc-ish markdown the agent edits / apply consumes.
// Existing rows are round-tripped VERBATIM (never rewrite a token); only their
// order changes. New rows become `- [NEW] text`. Deleted rows are dropped.
function emitMd(rows: Row[]): string {
  const lines: string[] = []
  for (const r of rows) {
    if (r.deleted) continue
    if (r.id) lines.push(r.raw)
    else if (r.newText.trim()) lines.push(`- [NEW] ${r.newText.trim()}`)
  }
  return lines.join('\n') + '\n'
}

const KIND_BADGE: Record<Row['kind'], string> = { clause: '', label: '¶', display: '⟦⟧' }

export function OutlineComponent({ shape }: { shape: any }) {
  const doc = shape.props.doc as string
  const slug = shape.props.slug as string
  const [rows, setRows] = useState<Row[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errMsg, setErrMsg] = useState('')
  const [view, setView] = useState<'outline' | 'depth' | 'md'>('outline')
  const [dirty, setDirty] = useState(false)
  const [apply, setApply] = useState<any>(null)
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dropIdx, setDropIdx] = useState<number | null>(null)
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map())
  // Chosen depth: the model's display parts, and the one token opened for editing.
  const [depth, setDepth] = useState<DepthModel | null>(null)
  const [opened, setOpened] = useState<Opened | null>(null)
  // True from an opened-token apply or undo until the model re-derived at the
  // head it wrote has loaded. Until then the displayed model is the one before
  // the edit: a token opened from it would pin the old revision and its preview
  // would be refused, so nothing opens while this is set.
  const [refreshing, setRefreshing] = useState(false)
  const openFrom = (open: OpenSpec, text: string, what?: string) => {
    if (refreshing) return
    setOpened(openToken(open, text, depth, what))
  }

  // `keepOpened` is the refresh after an opened-token apply or undo: the server
  // has re-derived the model at the new head, so the next opened token must be
  // read from it (its offsets and the revision it pins), while the panel that
  // just applied stays up to offer its undo.
  const load = useCallback((keepOpened = false) => {
    if (!keepOpened) setStatus('loading')
    fetch(`/api/projects/${encodeURIComponent(doc)}/outline-model?slug=${encodeURIComponent(slug)}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`outline-model ${r.status}`)
        const j = await r.json()
        setRows(parseOutlineMd(j.markdown || ''))
        setDepth({ revision: j.revision || null, displays: Array.isArray(j.displays) ? j.displays : [], prose: Array.isArray(j.prose) ? j.prose : [] })
        if (!keepOpened) setOpened(null)
        setRefreshing(false)
        setStatus('ready')
        setDirty(false)
        setApply(null)
      })
      .catch((e) => { setRefreshing(false); setStatus('error'); setErrMsg(String(e?.message || e)) })
  }, [doc, slug])

  useEffect(() => { load() }, [load])

  const move = (key: string, dir: -1 | 1) => {
    setRows((rs) => {
      const i = rs.findIndex((r) => r.key === key)
      const j = i + dir
      if (i < 0 || j < 0 || j >= rs.length) return rs
      const copy = rs.slice()
      ;[copy[i], copy[j]] = [copy[j], copy[i]]
      return copy
    })
    setDirty(true); setApply(null)
  }

  const reorderTo = (key: string, targetIdx: number) => {
    setRows((rs) => {
      const from = rs.findIndex((r) => r.key === key)
      if (from < 0) return rs
      const copy = rs.slice()
      const [it] = copy.splice(from, 1)
      const clamped = Math.max(0, Math.min(targetIdx > from ? targetIdx - 1 : targetIdx, copy.length))
      copy.splice(clamped, 0, it)
      return copy
    })
    setDirty(true); setApply(null)
  }

  const toggleDelete = (key: string) => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, deleted: !r.deleted } : r)))
    setDirty(true); setApply(null)
  }

  const insertAfter = (idx: number) => {
    setRows((rs) => {
      const copy = rs.slice()
      copy.splice(idx + 1, 0, { key: nextKey(), id: null, level: 0, kind: 'clause', body: '', raw: '', newText: '', deleted: false })
      return copy
    })
    setDirty(true); setApply(null)
  }

  const setNewText = (key: string, text: string) => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, newText: text } : r)))
    setDirty(true)
  }

  const doApply = () => {
    fetch(`/api/projects/${encodeURIComponent(doc)}/outline-apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, editedMd: emitMd(rows) }),
    })
      .then((r) => r.json())
      .then((j) => setApply(j))
      .catch((e) => setApply({ error: String(e?.message || e) }))
  }

  // --- drag reorder via the grip ---
  const onGripDown = (e: React.PointerEvent, key: string) => {
    stopEventPropagation(e)
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    setDragKey(key)
  }
  const onGripMove = (e: React.PointerEvent) => {
    if (!dragKey) return
    stopEventPropagation(e)
    const y = e.clientY
    let idx = rows.length
    for (let i = 0; i < rows.length; i++) {
      const el = rowRefs.current.get(rows[i].key)
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (y < rect.top + rect.height / 2) { idx = i; break }
    }
    setDropIdx(idx)
  }
  const onGripUp = (e: React.PointerEvent) => {
    if (!dragKey) return
    stopEventPropagation(e)
    if (dropIdx != null) reorderTo(dragKey, dropIdx)
    setDragKey(null); setDropIdx(null)
  }

  const dim = 'rgba(127,127,127,0.55)'
  const hoverShow: React.CSSProperties = { opacity: 0, transition: 'opacity 0.15s' }

  return (
    <HTMLContainer style={{ width: '100%', height: '100%', pointerEvents: 'all' }}>
      <style>{`
        .outline-shape .ol-row:hover .ol-handle { opacity: 1 !important; }
        .outline-shape .ol-row:hover { background: rgba(127,127,127,0.06); }
        .outline-shape .ol-arrow:hover, .outline-shape .ol-del:hover, .outline-shape .ol-ins:hover { color: rgba(127,127,127,1); }
        .outline-shape .ol-tab.active { color: var(--text, #1a1a1a); border-bottom: 1px solid currentColor; }
      `}</style>
      <div
        className="outline-shape"
        onPointerDown={(e) => stopEventPropagation(e)}
        onWheel={(e) => e.stopPropagation()}
        style={{
          width: '100%', height: '100%', boxSizing: 'border-box',
          background: 'var(--note-bg, #fbfbfa)', border: '1px solid rgba(127,127,127,0.18)',
          borderRadius: 6, display: 'flex', flexDirection: 'column',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          fontSize: 13, color: 'var(--text, #1a1a1a)', overflow: 'hidden',
        }}
      >
        {/* header */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px',
          borderBottom: '1px solid rgba(127,127,127,0.12)', flexShrink: 0,
          fontSize: 11, color: dim,
        }}>
          <span style={{ fontWeight: 600, letterSpacing: 0.3 }}>OUTLINE</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, opacity: 0.7 }} title={slug}>{slug || '(no slug)'}</span>
          <span style={{ display: 'flex', gap: 8 }}>
            <span className={`ol-tab ${view === 'outline' ? 'active' : ''}`} style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); setView('outline') }}>outline</span>
            <span className={`ol-tab ol-tab-depth ${view === 'depth' ? 'active' : ''}`} style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); setView('depth') }} title="Open the passage at a chosen depth: paragraph, sentence, clause, or one link or term of an equation">depth</span>
            <span className={`ol-tab ${view === 'md' ? 'active' : ''}`} style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); setView('md') }}>md</span>
          </span>
        </div>

        {/* body */}
        <div style={{ flex: 1, overflow: 'auto', padding: view === 'md' ? 0 : '4px 0' }}>
          {status === 'loading' && <div style={{ padding: 12, color: dim }}>loading…</div>}
          {refreshing && <div className="ol-refreshing" style={{ padding: '4px 12px', color: dim, fontSize: 11 }}>reading the outline at the revision just written…</div>}
          {status === 'error' && <div style={{ padding: 12, color: '#c55' }}>no outline model for this slug<br /><span style={{ fontSize: 11, opacity: 0.7 }}>{errMsg}</span></div>}

          {status === 'ready' && view === 'outline' && (
            <div onPointerMove={onGripMove} onPointerUp={onGripUp}>
              {rows.map((r, i) => (
                <div key={r.key}>
                  {dropIdx === i && dragKey && <div style={{ height: 2, background: 'rgba(124,58,237,0.7)', margin: '0 8px' }} />}
                  <div
                    className="ol-row"
                    ref={(el) => { if (el) rowRefs.current.set(r.key, el); else rowRefs.current.delete(r.key) }}
                    style={{
                      display: 'flex', alignItems: 'flex-start', gap: 4,
                      padding: '2px 8px 2px 4px',
                      paddingLeft: 4 + r.level * 16,
                      opacity: r.deleted ? 0.4 : dragKey === r.key ? 0.5 : 1,
                      textDecoration: r.deleted ? 'line-through' : 'none',
                    }}
                  >
                    {/* drag grip */}
                    <span
                      className="ol-handle"
                      style={{ ...hoverShow, cursor: 'grab', color: dim, userSelect: 'none', lineHeight: '18px', touchAction: 'none' }}
                      onPointerDown={(e) => onGripDown(e, r.key)}
                      title="Drag to reorder"
                    >⠿</span>
                    {/* up/down arrows */}
                    <span className="ol-handle" style={{ ...hoverShow, display: 'flex', flexDirection: 'column', lineHeight: '9px', fontSize: 9, color: dim }}>
                      <span className="ol-arrow" style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); move(r.key, -1) }} title="Move up">▲</span>
                      <span className="ol-arrow" style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); move(r.key, 1) }} title="Move down">▼</span>
                    </span>
                    {/* bullet + body */}
                    <span style={{ color: dim, lineHeight: '18px' }}>•</span>
                    {r.kind !== 'clause' && <span style={{ color: dim, fontSize: 10, lineHeight: '18px' }}>{KIND_BADGE[r.kind]}</span>}
                    <span style={{ flex: 1, lineHeight: '18px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {r.id ? r.body : (
                        <input
                          value={r.newText}
                          placeholder="new candidate…"
                          onPointerDown={(e) => stopEventPropagation(e)}
                          onChange={(e) => setNewText(r.key, e.target.value)}
                          style={{ width: '100%', border: 'none', borderBottom: '1px dashed rgba(124,58,237,0.5)', background: 'transparent', font: 'inherit', color: 'inherit', outline: 'none' }}
                        />
                      )}
                    </span>
                    {r.id && r.kind === 'clause' && (
                      <span className="ol-handle ol-open" style={{ ...hoverShow, cursor: 'pointer', color: dim, fontSize: 11 }}
                        onPointerDown={(e) => { stopEventPropagation(e); openFrom({ leaf: r.id! }, r.body) }}
                        title="Open this clause to edit it">open</span>
                    )}
                    {/* row actions */}
                    <span className="ol-handle" style={{ ...hoverShow, display: 'flex', gap: 4, color: dim }}>
                      <span className="ol-ins" style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); insertAfter(i) }} title="Insert below">＋</span>
                      <span className="ol-del" style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); toggleDelete(r.key) }} title={r.deleted ? 'Undo delete' : 'Delete'}>×</span>
                    </span>
                  </div>
                  {r.id && r.kind === 'display' && (
                    <DisplayParts display={depth?.displays.find((d) => d.leaf === r.id)} level={r.level}
                      onOpen={(open, text) => openFrom(open, text)} />
                  )}
                </div>
              ))}
              {dropIdx === rows.length && dragKey && <div style={{ height: 2, background: 'rgba(124,58,237,0.7)', margin: '0 8px' }} />}
              {rows.length === 0 && <div style={{ padding: 12, color: dim }}>empty outline</div>}
            </div>
          )}

          {status === 'ready' && view === 'depth' && (
            <DepthView depth={depth} rows={rows} onOpen={(open, text, what) => openFrom(open, text, what)} />
          )}

          {status === 'ready' && view === 'md' && (
            <pre style={{ margin: 0, padding: 10, fontSize: 11.5, fontFamily: '"SF Mono", Menlo, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--text,#1a1a1a)' }}>{emitMd(rows)}</pre>
          )}
        </div>

        {opened && status === 'ready' && (
          <OpenedPanel doc={doc} slug={slug} opened={opened} setOpened={setOpened} onWritten={() => { setRefreshing(true); load(true) }} />
        )}

        {/* footer / apply */}
        <div style={{ flexShrink: 0, borderTop: '1px solid rgba(127,127,127,0.12)', padding: '5px 8px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: dim }}>
          <span style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); load() }} title="Reload from model">↻ reset</span>
          <span style={{ flex: 1 }} />
          {apply && (
            apply.error ? <span style={{ color: '#c55' }}>error</span>
              : apply.ok ? <span style={{ color: '#4a9' }}>✓ {(apply.moves?.length ? 'moved ' : '')}{apply.inserts?.length ? `+${apply.inserts.length} ` : ''}{apply.deletes?.length ? `−${apply.deletes.length}` : ''}valid</span>
                : <span style={{ color: '#c55' }} title={(apply.violations || []).join('\n')}>✕ {apply.violations?.length || 0} violation(s)</span>
          )}
          <span
            onPointerDown={(e) => { stopEventPropagation(e); if (dirty) doApply() }}
            style={{ cursor: dirty ? 'pointer' : 'default', opacity: dirty ? 1 : 0.4, fontWeight: 600, color: dirty ? 'var(--accent,#7c3aed)' : dim }}
            title="Validate the edited outline against the move-only model"
          >apply</span>
        </div>
      </div>
    </HTMLContainer>
  )
}

type Part = { start: number; end: number; text: string } | null
type Link = { index: number; start: number; end: number; text: string; relationBefore: string | null; summands: { start: number; end: number; text: string }[] }
type DisplayRow = {
  index: number; row: Part; content?: Part; lhs: Part; relation: Part; rhs: Part; links?: Link[]
  punct?: Part; label: (Part & { key: string }) | null; attach: number | null
}
type Display = { leaf: string; start?: number; env: string | null; rows: DisplayRow[] }
type Sentence = { index: number; start: number; end: number; text: string; clauses: string[] }
type Paragraph = { index: number; start: number; end: number; text: string; sentences: Sentence[] }
type DepthModel = { revision: string | null; displays: Display[]; prose: Paragraph[] }
type OpenSpec =
  | { leaf: string; row?: number; part?: 'row' | 'rhs' | 'lhs' | 'link' | 'summand' | 'attach'; link?: number; summand?: number }
  | { paragraph: number; sentence?: number }
type Opened = {
  open: OpenSpec; what: string; original: string; text: string; revision: string | null
  label: string | null; preview?: any; applied?: any; undone?: any; error?: string; busy?: boolean
}

function openToken(open: OpenSpec, text: string, depth: DepthModel | null, what?: string): Opened {
  const display = 'leaf' in open && open.row !== undefined ? depth?.displays.find((d) => d.leaf === open.leaf) : null
  const row = 'leaf' in open ? display?.rows[open.row ?? -1] : undefined
  if ('leaf' in open && open.part === 'attach') {
    // A zero-width span at the row's attach point: the edit inserts a label.
    return { open, what: what ?? `new label for row ${(open.row ?? 0) + 1}`, original: '', text: '\\label{}', revision: depth?.revision || null, label: 'inserted where a label attaches, after the row' }
  }
  const label = row ? (row.label ? `\\label{${row.label.key}}` : 'no label — a label can attach after this row') : null
  const named = what ?? ('paragraph' in open ? (open.sentence === undefined ? `paragraph ${open.paragraph + 1}` : `sentence ${open.sentence + 1} of paragraph ${open.paragraph + 1}`)
    : open.row === undefined ? 'clause' : open.part === 'rhs' ? `right-hand side of row ${open.row + 1}` : `equality, row ${open.row + 1}`)
  return { open, what: named, original: text, text, revision: depth?.revision || null, label }
}

const mono: React.CSSProperties = { fontFamily: '"SF Mono", Menlo, monospace', fontSize: 11.5 }

function DisplayParts({ display, level, onOpen }: { display?: Display; level: number; onOpen: (open: OpenSpec, text: string) => void }) {
  if (!display || !display.rows.length) return null
  const dim = 'rgba(127,127,127,0.55)'
  return (
    <div className="ol-display-parts" style={{ paddingLeft: 24 + (level + 1) * 16, paddingRight: 8, paddingBottom: 2 }}>
      {display.rows.map((row) => (
        <div key={row.index} className="ol-eq-row" style={{ display: 'flex', alignItems: 'baseline', gap: 6, ...mono }}>
          <span style={{ flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {row.lhs?.text}{row.relation ? ` ${row.relation.text} ` : ''}<span style={{ background: 'rgba(124,58,237,0.08)' }}>{row.rhs?.text}</span>
          </span>
          {row.label || !Number.isInteger(row.attach)
            ? <span className="ol-label" style={{ color: row.label ? '#4a7' : dim, fontSize: 10 }} title={row.label ? 'This row’s label' : undefined}>
              {row.label ? `\\label{${row.label.key}}` : ''}
            </span>
            : <span className="ol-label ol-add-label" style={{ cursor: 'pointer', color: dim, fontSize: 10 }} title={"Insert a \\label at the end of this row"}
              onPointerDown={(e) => { stopEventPropagation(e); onOpen({ leaf: display.leaf, row: row.index, part: 'attach' }, '') }}>＋label</span>}
          {row.row && <span className="ol-open-eq" style={{ cursor: 'pointer', color: dim, fontSize: 10 }}
            onPointerDown={(e) => { stopEventPropagation(e); onOpen({ leaf: display.leaf, row: row.index, part: 'row' }, (row.content ?? row.row)!.text) }}>open equality</span>}
          {row.rhs && <span className="ol-open-rhs" style={{ cursor: 'pointer', color: dim, fontSize: 10 }}
            onPointerDown={(e) => { stopEventPropagation(e); onOpen({ leaf: display.leaf, row: row.index, part: 'rhs' }, row.rhs!.text) }}>open rhs</span>}
        </div>
      ))}
    </div>
  )
}

// The depth view: the passage at the level the reader chooses. Prose starts
// as paragraphs, which expand to sentences and then to clauses; a display row
// starts as its chain at a glance (`A = ⋯ = E`), which expands to every link,
// and a link with top-level + or - expands to its summands. Every level has an
// open control; opening makes only that span editable (the server's
// openedSpan), so labels, joiners and every other byte stay as they are.
const clip = (t: string, n = 90) => { const v = t.replace(/\s+/g, ' ').trim(); return v.length > n ? `${v.slice(0, n - 1)}…` : v }

function DepthView({ depth, rows, onOpen }: { depth: DepthModel | null; rows: Row[]; onOpen: (open: OpenSpec, text: string, what: string) => void }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const dim = 'rgba(127,127,127,0.55)'
  if (!depth) return null
  const toggle = (key: string) => setExpanded((ex) => { const next = new Set(ex); if (next.has(key)) next.delete(key); else next.add(key); return next })
  const bodyOf = (id: string) => rows.find((r) => r.id === id)?.body ?? id
  const caret = (key: string, can = true) => (
    <span className="ol-depth-caret" style={{ width: 12, cursor: can ? 'pointer' : 'default', color: dim, userSelect: 'none', visibility: can ? 'visible' : 'hidden' }}
      onPointerDown={(e) => { stopEventPropagation(e); if (can) toggle(key) }}>{expanded.has(key) ? '▾' : '▸'}</span>
  )
  const open = (cls: string, title: string, fn: () => void) => (
    <span className={`ol-depth-open ${cls}`} style={{ cursor: 'pointer', color: dim, fontSize: 10, whiteSpace: 'nowrap' }} title={title}
      onPointerDown={(e) => { stopEventPropagation(e); fn() }}>open</span>
  )
  const line = (indent: number, children: React.ReactNode, cls = '') => (
    <div className={`ol-depth-node ${cls}`} style={{ display: 'flex', alignItems: 'baseline', gap: 6, padding: '1px 8px', paddingLeft: 6 + indent * 14 }}>{children}</div>
  )
  type Item = { at: number; node: React.ReactNode }
  const items: Item[] = []
  for (const p of depth.prose) {
    const pk = `p${p.index}`
    items.push({ at: p.start, node: (
      <div key={pk}>
        {line(0, <>{caret(pk)}<span style={{ color: dim, fontSize: 10 }}>¶</span><span style={{ flex: 1 }}>{expanded.has(pk) ? `paragraph ${p.index + 1}` : clip(p.text)}</span>
          {open('ol-open-paragraph', 'Open this paragraph to edit it', () => onOpen({ paragraph: p.index }, p.text, `paragraph ${p.index + 1}`))}</>, 'ol-depth-paragraph')}
        {expanded.has(pk) && p.sentences.map((sn) => {
          const sk = `${pk}s${sn.index}`
          return (
            <div key={sk}>
              {line(1, <>{caret(sk, sn.clauses.length > 1)}<span style={{ flex: 1 }}>{expanded.has(sk) ? `sentence ${sn.index + 1}` : clip(sn.text, 120)}</span>
                {open('ol-open-sentence', 'Open this sentence to edit it', () => onOpen({ paragraph: p.index, sentence: sn.index }, sn.text, `sentence ${sn.index + 1} of paragraph ${p.index + 1}`))}</>, 'ol-depth-sentence')}
              {expanded.has(sk) && sn.clauses.map((id) => (
                <div key={`${sk}${id}`}>{line(2, <><span style={{ width: 12 }} /><span style={{ flex: 1 }}>{bodyOf(id)}</span>
                  {open('ol-open-clause', 'Open this clause to edit it', () => onOpen({ leaf: id }, bodyOf(id), 'clause'))}</>, 'ol-depth-clause')}</div>
              ))}
            </div>
          )
        })}
      </div>
    ) })
  }
  for (const d of depth.displays) {
    d.rows.forEach((row) => {
      const links = row.links || []
      const rk = `d${d.leaf}r${row.index}`
      const rel = (k: number) => links[k]?.relationBefore ?? ''
      const glance = links.length > 2 ? `${links[0].text} ${rel(1)} ⋯ ${rel(links.length - 1)} ${links[links.length - 1].text}`
        : links.length === 2 ? `${links[0].text} ${rel(1)} ${links[1].text}` : (row.content ?? row.row)?.text ?? ''
      const labelBadge = row.label || !Number.isInteger(row.attach)
        ? <span className="ol-label" style={{ color: row.label ? '#4a7' : dim, fontSize: 10 }}>{row.label ? `\\label{${row.label.key}}` : ''}</span>
        : <span className="ol-label ol-add-label" style={{ cursor: 'pointer', color: dim, fontSize: 10 }} title={"Insert a \\label at the end of this row"}
          onPointerDown={(e) => { stopEventPropagation(e); onOpen({ leaf: d.leaf, row: row.index, part: 'attach' }, '', `new label for row ${row.index + 1}`) }}>＋label</span>
      const linkName = (k: number) => (k === 0 ? 'left side' : `link ${k + 1}`)
      items.push({ at: (d.start ?? row.row?.start ?? 0) + row.index / 1000, node: (
        <div key={rk} style={mono}>
          {line(0, <>{caret(rk, links.length > 1)}<span style={{ color: dim, fontSize: 10 }}>⟦⟧</span>
            <span className="ol-depth-glance" style={{ flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{expanded.has(rk) ? links.map((l, k) => `${k ? ` ${l.relationBefore} ` : ''}${l.text}`).join('') : glance}</span>
            {labelBadge}
            {open('ol-open-row', 'Open the whole equation (not its label)', () => onOpen({ leaf: d.leaf, row: row.index, part: 'row' }, (row.content ?? row.row)!.text, `equation, row ${row.index + 1}`))}</>, 'ol-depth-row')}
          {expanded.has(rk) && links.map((l) => {
            const lk = `${rk}l${l.index}`
            return (
              <div key={lk}>
                {line(1, <>{caret(lk, l.summands.length > 1)}<span style={{ color: dim, width: 24, textAlign: 'right' }}>{l.relationBefore ?? ''}</span>
                  <span style={{ flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{l.text}</span>
                  {open('ol-open-link', `Open only this ${linkName(l.index)}`, () => onOpen({ leaf: d.leaf, row: row.index, part: 'link', link: l.index }, l.text, `${linkName(l.index)} of the chain`))}</>, 'ol-depth-link')}
                {expanded.has(lk) && l.summands.map((t, j) => (
                  <div key={`${lk}t${j}`}>{line(2, <><span style={{ width: 12 }} /><span style={{ color: dim, width: 12 }}>{j ? l.text.slice(l.summands[j - 1].end - l.start, t.start - l.start).trim() : ''}</span>
                    <span style={{ flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{t.text}</span>
                    {open('ol-open-summand', 'Open only this term', () => onOpen({ leaf: d.leaf, row: row.index, part: 'summand', link: l.index, summand: j }, t.text, `term ${j + 1} of ${linkName(l.index)}`))}</>, 'ol-depth-summand')}</div>
                ))}
              </div>
            )
          })}
        </div>
      ) })
    })
  }
  items.sort((a, b) => a.at - b.at)
  return (
    <div className="ol-depth" style={{ padding: '4px 0' }}>
      {items.map((it) => it.node)}
      {!items.length && <div style={{ padding: 12, color: dim }}>nothing to open at depth here{depth.prose.length ? '' : ' (reopen the span to get paragraph and sentence levels)'}</div>}
    </div>
  )
}

function OpenedPanel({ doc, slug, opened, setOpened, onWritten }: { doc: string; slug: string; opened: Opened; setOpened: (o: Opened | null) => void; onWritten: () => void }) {
  const post = async (body: any) => {
    const r = await fetch(`/api/projects/${encodeURIComponent(doc)}/outline-apply`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
    return j
  }
  const run = (what: 'preview' | 'apply' | 'undo') => {
    setOpened({ ...opened, busy: true, error: undefined })
    const body = what === 'undo'
      ? { undo: opened.applied.undo, mode: 'apply' }
      : { slug, open: opened.open, text: opened.text, mode: what, expectedRevision: opened.revision }
    post(body)
      .then((j) => {
        setOpened({
          ...opened, busy: false, error: undefined,
          ...(what === 'preview' ? { preview: j } : what === 'apply' ? { applied: j, preview: j } : { undone: j }),
        })
        if (what !== 'preview') onWritten()
      })
      .catch((e) => setOpened({ ...opened, busy: false, error: String(e?.message || e) }))
  }
  const dim = 'rgba(127,127,127,0.6)'
  const btn = (enabled: boolean): React.CSSProperties => ({ cursor: enabled ? 'pointer' : 'default', opacity: enabled ? 1 : 0.4, fontWeight: 600, color: enabled ? 'var(--accent,#7c3aed)' : dim })
  const locked = Boolean(opened.applied)
  const shown = opened.preview
  return (
    <div className="ol-opened" style={{ flexShrink: 0, borderTop: '1px solid rgba(127,127,127,0.18)', padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}
      onPointerDown={(e) => stopEventPropagation(e)}>
      <div style={{ display: 'flex', gap: 8, color: dim }}>
        <span style={{ fontWeight: 600 }}>OPENED</span>
        <span style={{ flex: 1 }}>{opened.what}</span>
        {opened.label && <span className="ol-opened-label" style={{ color: opened.label.startsWith('\\label') ? '#4a7' : dim }}>{opened.label}</span>}
        <span style={{ cursor: 'pointer' }} onPointerDown={(e) => { stopEventPropagation(e); setOpened(null) }} title="Close">×</span>
      </div>
      <textarea className="ol-opened-text" value={opened.text} disabled={locked}
        onChange={(e) => setOpened({ ...opened, text: e.target.value, preview: undefined })}
        style={{ ...mono, width: '100%', boxSizing: 'border-box', minHeight: 44, resize: 'vertical' }} />
      {shown && (
        <div className="ol-opened-diff" style={{ ...mono, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          <div style={{ color: '#c55' }}>− {shown.before}</div>
          <div style={{ color: '#4a9' }}>+ {shown.after}</div>
          <div style={{ color: dim }}>{shown.file} bytes {shown.span?.start}–{shown.span?.end}; nothing else changes</div>
        </div>
      )}
      {opened.error && <div className="ol-opened-error" style={{ color: '#c55' }}>{opened.error}</div>}
      {opened.applied && <div className="ol-opened-applied" style={{ color: '#4a9' }}>applied at {String(opened.applied.revision || '').slice(0, 9)}{opened.undone ? `; undone at ${String(opened.undone.revision || '').slice(0, 9)}` : ''}</div>}
      <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
        <span className="ol-preview" style={btn(!locked && !opened.busy)} onPointerDown={(e) => { stopEventPropagation(e); if (!locked && !opened.busy) run('preview') }}>preview</span>
        <span className="ol-apply" style={btn(!locked && !opened.busy && Boolean(shown))} title="Apply the previewed change" onPointerDown={(e) => { stopEventPropagation(e); if (!locked && !opened.busy && shown) run('apply') }}>apply</span>
        <span className="ol-undo" style={btn(locked && !opened.undone && !opened.busy)} onPointerDown={(e) => { stopEventPropagation(e); if (locked && !opened.undone && !opened.busy) run('undo') }}>undo</span>
      </div>
    </div>
  )
}

export class OutlineShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'outline' as const
  static override props = outlineProps

  getDefaultProps() {
    return { w: 380, h: 460, doc: '', slug: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override isAspectRatioLocked = () => false

  component(shape: any) {
    return <OutlineComponent shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} rx={6} ry={6} />
  }
}
