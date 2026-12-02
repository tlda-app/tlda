import { useEffect, useMemo, useState } from 'react'
import type { Editor } from 'tldraw'
import type { SvgDocument, SvgPage } from './loaders/types'
import { openSource } from './sourceEditorJump'
import { leanCheckSummary } from './classroom/paperLeanSource'
import type { LeanCheck } from './leanReading'
import './PaperLeanMode.css'

// The paper beside its Lean (shared/paper-lean-correspondence.mjs, written by
// the build as `<primary>-paper-lean.json`): body results first, each followed
// by what its statement cites, what Lean's statement takes, and, folded, what
// its proof cites. Paper kinds pair with Lean kinds: a claim with a theorem,
// an assumption or definition with a structure or def. Nothing here judges
// whether a pairing is right; it sets the two side by side.

interface LeanField { path: string; line: number; structure: string; field: string; part: string | null; text: string }
interface LeanBlock {
  path: string; startLine: number; endLine: number; part: string | null; kind: 'theorem' | 'structure' | 'def' | 'none' | string
  name: string | null; source: string; check: (LeanCheck & { status: LeanCheck['status'] }) | null
  fields: Array<{ name: string; line: number; text: string; comment: string; tags: { label: string; part: string | null }[]; leanOnly: boolean; structure: string }>
}
interface Row {
  key: string; via: 'body' | 'statement' | 'section' | 'lean' | 'proof' | 'unreached'; depth: number; parent: string | null; repeat?: boolean
  target?: string; label?: string; kind?: 'claim' | 'assumption' | 'definition' | 'equation' | 'section'; envName?: string | null; number?: string | null
  title?: string | null; page?: number | null; body?: boolean; file?: string | null; line?: number | null
  clip?: { page: number; yTop: number; yBottom: number } | null
  lean?: { pairing: 'paired' | 'kind-mismatch' | 'fields' | 'empty-header' | 'none'; blocks: LeanBlock[]; fields: LeanField[]
    leanOnly: { name: string; role: 'hypothesis' | 'setting'; path: string; line: number; doc: string | null }[]
    hiddenFields: { structure: string; field: string; path: string; line: number; comment: string }[] }
}
interface Record { project: string; revision: string; reached: number; targets: { target: string; root: string }[]; rows: Row[] }

const KIND_WORD: { [kind: string]: string } = { claim: 'Result', assumption: 'Assumption', definition: 'Definition', equation: 'Equation', section: 'Section' }
const VIA_WORD: { [via: string]: string } = { statement: 'cited in the statement', section: 'in that section', lean: 'taken by the Lean statement', proof: 'used in the proof', body: 'body result', unreached: 'not reached' }

export function primaryTarget(document: SvgDocument) {
  return document.targets?.[0]?.name || document.pages[0]?.targetName || null
}

export const paperLeanUrl = (document: SvgDocument) => {
  const target = primaryTarget(document)
  return target && document.basePath ? `${document.basePath}${target}-paper-lean.json` : null
}

/** The page of `target` numbered `page` within it. */
function pageOf(document: SvgDocument, target: string | undefined, page: number) {
  const primary = primaryTarget(document)
  return document.pages.find((p, index) => (p.targetName || primary) === target && (p.pageInTarget ?? index + 1) === page) || null
}

function rowName(row: Row) {
  const word = row.envName || (row.kind === 'equation' ? 'Eq.' : KIND_WORD[row.kind || ''] || '')
  const number = row.number ? (row.kind === 'equation' ? `(${row.number})` : row.number) : row.label
  return `${word} ${number}`.trim()
}

function PaperClip({ document, row }: { document: SvgDocument; row: Row }) {
  const page = row.clip ? pageOf(document, row.target, row.clip.page) : null
  if (!row.clip || !page) return <p className="plm-note">No rendered position for this item.</p>
  const off = page.viewBoxOffset ?? -72
  const w = page.pdfWidth ?? 612, h = page.pdfHeight ?? 792
  const top = row.clip.yTop - 4, height = Math.min(row.clip.yBottom - row.clip.yTop + 10, 420)
  return <svg className="plm-clip" viewBox={`${off + 60} ${top} ${w - 120} ${height}`} role="img" aria-label={`${rowName(row)} as printed`}>
    <image href={page.src} x={off} y={off} width={w} height={h} />
  </svg>
}

function goToPaper(editor: Editor, document: SvgDocument, row: Row) {
  if (!row.clip) return false
  const page: SvgPage | null = pageOf(document, row.target, row.clip.page)
  if (!page) return false
  const off = page.viewBoxOffset ?? -72, h = page.pdfHeight ?? 792
  const y = page.bounds.y + ((row.clip.yTop - off) / h) * page.bounds.h
  editor.centerOnPoint({ x: page.bounds.x + page.bounds.w / 2, y: y + 120 }, { animation: { duration: 300 } })
  return true
}

function Chip({ tone, children, title }: { tone: 'ok' | 'warn' | 'bad' | 'src' | 'mute'; children: React.ReactNode; title?: string }) {
  return <span className={`plm-chip plm-${tone}`} title={title}>{children}</span>
}

function pairingChip(row: Row) {
  const lean = row.lean!
  const want = row.kind === 'claim' ? 'theorem' : 'structure or def'
  switch (lean.pairing) {
    case 'paired': return null
    case 'kind-mismatch': return <Chip tone="warn">Lean has no {want} here: {lean.blocks.map(b => b.kind).join(', ')}</Chip>
    case 'fields': return <Chip tone="warn">no block of its own: fields only</Chip>
    case 'empty-header': return <Chip tone="bad">Lean header with no declaration</Chip>
    default: return <Chip tone="bad">no Lean counterpart</Chip>
  }
}

function checkChip(check: LeanBlock['check']) {
  if (!check) return null
  const summary = leanCheckSummary(check as LeanCheck)
  return <Chip tone={check.status === 'checked' ? 'ok' : check.status === 'partial' ? 'warn' : 'bad'} title={summary.text}>
    {check.status === 'checked' ? '✓ ' : ''}{summary.text}</Chip>
}

function LeanSide({ project, row }: { project: string; row: Row }) {
  const lean = row.lean!
  const open = (path: string, line: number) => { void openSource(project, path, line) }
  // A claim pairs with its theorem; structures under its label are its
  // hypotheses, bundled. Otherwise the structures and defs are the pairing.
  const primary = lean.blocks.filter(b => row.kind === 'claim' ? b.kind === 'theorem' : b.kind === 'structure' || b.kind === 'def')
  const others = lean.blocks.filter(b => !primary.includes(b))
  return <div className="plm-lean">
    {primary.map(block => <div key={block.path + block.startLine}>
      <h4>Lean · {block.kind} <button type="button" className="plm-link" onClick={() => open(block.path, block.startLine)}>{block.name || block.path}</button>{block.part ? ` · ${block.part}` : ''}</h4>
      <pre>{block.check?.statement || block.source}</pre>
      {block.check?.statement && <p className="plm-note">The statement as Lean prints it, from the check record.</p>}
      {!block.check?.statement && block.kind !== 'theorem' && <p className="plm-note">Source as written in the companion; Lean's checker records theorems only.</p>}
    </div>)}
    {others.length > 0 && <div>
      <h4>{row.kind === 'claim' ? 'Hypotheses bundled under this label' : 'Other Lean under this label'}</h4>
      <ul className="plm-list">{others.map(block => <li key={block.path + block.startLine}>
        <button type="button" className="plm-link" onClick={() => open(block.path, block.startLine)}>{block.name || 'header only'}</button> <span className="plm-mute">{block.kind}{block.part ? ` · ${block.part}` : ''}</span></li>)}</ul>
    </div>}
    {lean.fields.length > 0 && <div>
      <h4>Fields that name this {KIND_WORD[row.kind || '']?.toLowerCase() || 'item'}</h4>
      <table className="plm-fields"><tbody>{lean.fields.map(field => <tr key={field.path + field.line + field.part}>
        <td>{field.part ? `(${field.part})` : 'whole'}</td>
        <td><button type="button" className="plm-link" onClick={() => open(field.path, field.line)}>{field.structure}.{field.field}</button><pre>{field.text.trim()}</pre></td>
      </tr>)}</tbody></table>
    </div>}
    {lean.leanOnly.length > 0 && <div>
      <h4>In Lean's statement, not the paper's</h4>
      <ul className="plm-list">{lean.leanOnly.map(item => <li key={item.name}>
        <button type="button" className="plm-link" onClick={() => open(item.path, item.line)}>{item.name}</button>{' '}
        {item.role === 'hypothesis' ? <Chip tone="warn">assumed in Lean, not proved</Chip> : <span className="plm-mute">setting</span>}
        {item.doc && <div className="plm-note">{item.doc}</div>}</li>)}</ul>
    </div>}
    {lean.hiddenFields.length > 0 && <div>
      <h4>Lean conventions the paper does not print</h4>
      <ul className="plm-list">{lean.hiddenFields.map(item => <li key={item.structure + item.field}>
        <button type="button" className="plm-link" onClick={() => open(item.path, item.line)}>{item.structure}.{item.field}</button> <span className="plm-mute">{item.comment}</span></li>)}</ul>
    </div>}
    {!lean.blocks.length && !lean.fields.length && <p className="plm-empty">No companion block or field names {row.label}.</p>}
  </div>
}

function RowView({ project, document, editor, row, onPaper, repeats, foldedProof, onToggleProof }: {
  project: string; document: SvgDocument; editor: Editor; row: Row; onPaper: () => void
  repeats: Row[]; foldedProof: number; onToggleProof: () => void; byKey: Map<string, Row>
}) {
  const theorem = row.lean?.blocks.find(b => b.kind === 'theorem')
  return <section className={`plm-row${row.depth ? ' plm-dep' : ''}`} style={{ marginLeft: Math.min(row.depth, 6) * 22 }}>
    <header>
      <b>{rowName(row)}</b>{row.title ? <span> {row.title}</span> : null}
      {row.page ? <span className="plm-mute">p. {row.page}{row.body ? ' · body' : ''}{row.target && row.target !== primaryTarget(document) ? ` · ${row.target}` : ''}</span> : null}
      {row.via !== 'body' && row.via !== 'unreached' && <span className="plm-mute">· {VIA_WORD[row.via]}</span>}
      <span className="plm-grow" />
      {pairingChip(row)}
      {theorem && checkChip(theorem.check)}
      {row.lean && row.lean.leanOnly.some(item => item.role === 'hypothesis') && <Chip tone="warn">{row.lean.leanOnly.filter(item => item.role === 'hypothesis').length} result(s) assumed in Lean</Chip>}
      <button type="button" className="plm-link" disabled={!row.clip} onClick={() => { if (goToPaper(editor, document, row)) onPaper() }}>Paper</button>
    </header>
    {row.kind !== 'section' && <div className="plm-pair">
      <div><h4>Paper</h4><PaperClip document={document} row={row} /></div>
      <LeanSide project={project} row={row} />
    </div>}
    {repeats.length > 0 && <p className="plm-note">Also uses, shown above: {repeats.map(r => r.key.split('\u0000')[1]).join(', ')}</p>}
    {foldedProof > 0 && <button type="button" className="plm-link plm-fold" onClick={onToggleProof}>▸ {foldedProof} more used in the proof</button>}
  </section>
}

export function PaperLeanMode({ document, editor, onClose }: { document: SvgDocument; editor: Editor; onClose: () => void }) {
  const url = paperLeanUrl(document)
  const [record, setRecord] = useState<Record | null>(null)
  const [problem, setProblem] = useState('')
  const [openProofs, setOpenProofs] = useState<Set<string>>(new Set())
  const [showUnreached, setShowUnreached] = useState(false)
  useEffect(() => {
    if (!url) return
    let active = true
    fetch(url, { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status} at ${new Date().toISOString()}.`)
        return response.json() as Promise<Record>
      })
      .then(value => { if (active) setRecord(value) })
      .catch(error => { if (active) setProblem(error.message) })
    return () => { active = false }
  }, [url])
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])

  const view = useMemo(() => {
    if (!record) return null
    const byKey = new Map(record.rows.filter(r => !r.repeat).map(r => [r.key, r]))
    const reached = record.rows.slice(0, record.reached)
    // A row is folded when it, or a row above it, is a proof dependency whose
    // parent's proof is not opened.
    const folded = (row: Row) => {
      for (let at: Row | undefined = row; at; at = at.parent ? byKey.get(at.parent) : undefined) {
        if (at.via === 'proof' && at.parent && !openProofs.has(at.parent)) return true
      }
      return false
    }
    const visible: { row: Row; repeats: Row[]; foldedProof: number }[] = []
    const entry = new Map<string, { row: Row; repeats: Row[]; foldedProof: number }>()
    for (const row of reached) {
      const owner = row.parent ? entry.get(row.parent) : undefined
      if (row.repeat) { owner?.repeats.push(row); continue }
      if (folded(row)) {
        if (row.via === 'proof' && owner) owner.foldedProof++
        continue
      }
      const shown = { row, repeats: [], foldedProof: 0 }
      entry.set(row.key, shown)
      visible.push(shown)
    }
    const unreached = record.rows.slice(record.reached).filter(r => !r.repeat && r.depth === 0)
    const counts = { body: reached.filter(r => r.via === 'body').length, rows: byKey.size }
    return { byKey, visible, unreached, counts }
  }, [record, openProofs])

  return <div className="plm-overlay" role="dialog" aria-label="Paper and Lean side by side" onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
    <div className="plm-bar">
      <b>Paper ⇄ Lean</b>
      <span className="plm-mute">{view ? `${view.counts.body} body results, each followed by what it uses · build ${record!.revision.slice(0, 7)}` : problem || 'Loading…'}</span>
      <span className="plm-grow" />
      <button type="button" onClick={onClose}>Back to the paper</button>
    </div>
    {problem && <p className="plm-empty" role="status">{problem}</p>}
    {view && <main>
      {view.visible.map(({ row, repeats, foldedProof }) => <RowView key={row.key + row.parent} project={document.name} document={document} editor={editor} row={row}
        byKey={view.byKey} repeats={repeats} foldedProof={foldedProof} onPaper={onClose}
        onToggleProof={() => setOpenProofs(previous => new Set(previous).add(row.key))} />)}
      {view.unreached.length > 0 && <div className="plm-unreached">
        <button type="button" className="plm-link" onClick={() => setShowUnreached(v => !v)}>{showUnreached ? '▾' : '▸'} {view.unreached.length} items no body result reaches</button>
        {showUnreached && view.unreached.map(row => <RowView key={row.key} project={document.name} document={document} editor={editor} row={row}
          byKey={view.byKey} repeats={[]} foldedProof={0} onPaper={onClose} onToggleProof={() => {}} />)}
      </div>}
    </main>}
  </div>
}

/** The pill that enters the mode, shown when the build wrote the record. */
export function PaperLeanToggle({ document, editor }: { document: SvgDocument; editor: Editor | null }) {
  const url = paperLeanUrl(document)
  const [available, setAvailable] = useState(false)
  const [active, setActive] = useState(false)
  useEffect(() => {
    if (!url) return
    let live = true
    fetch(url, { method: 'HEAD', cache: 'no-store' }).then(response => { if (live) setAvailable(response.ok) }).catch(() => {})
    return () => { live = false }
  }, [url])
  if (!available || !editor) return null
  return <>
    <button type="button" className="plm-pill" aria-pressed={active} onClick={() => setActive(value => !value)}>Paper ⇄ Lean</button>
    {active && <PaperLeanMode document={document} editor={editor} onClose={() => setActive(false)} />}
  </>
}
