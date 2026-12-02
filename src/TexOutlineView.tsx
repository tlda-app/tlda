import { Fragment, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { diffTokens } from '../shared/word-diff.mjs'
import { formatTexOutlineFile } from '../shared/tex-outline-file.mjs'
import type { TexOutlinePreview } from '../shared/tex-outline.mjs'
import { TexOutlineEdit, type TexOutlineSnapshot } from './TexOutlineEdit'
import './TexOutlineView.css'

const depths = ['Headings', 'Named blocks', 'Paragraphs', 'Sentences', 'Clauses']
type Lock = TexOutlineSnapshot['meta']['lock']
type Report = Omit<TexOutlinePreview, 'nextSource'>

function setLineLocks(body: string, lock: Lock) {
  return body.replace(/^( *[-#]+ .* \{#[\w:-]+(?: \.lead)?)(?: \.locked)?\}$/gm,
    (_, row) => row + (lock === 'moves' ? ' .locked}' : '}'))
}

function WordDiff({ before, after }: { before: string; after: string }) {
  const a = before.match(/\S+|\s+/g) ?? []
  const b = after.match(/\S+|\s+/g) ?? []
  const { matches } = diffTokens(a, b)
  let left = 0, right = 0
  return [...matches, [a.length, b.length]].map(([i, j]) => {
    const deleted = a.slice(left, i).join(''), added = b.slice(right, j).join('')
    left = i + 1
    right = j + 1
    return <Fragment key={i}>{deleted && <del>{deleted}</del>}{added && <ins>{added}</ins>}{a[i]}</Fragment>
  })
}

function Changes({ report, snapshot }: { report: Report; snapshot: TexOutlineSnapshot }) {
  const { moved, deleted, inserted } = report.structural
  const locked = new Set(report.lockViolations.map(c => c.id))
  const groups: Array<[string, Report['textEdits']]> = [
    ['Text changes', report.textEdits.filter(c => !locked.has(c.id))],
    ['Locked text changed', report.lockViolations],
  ]
  const label = (id: string) => {
    const span = snapshot.spans[id]
    return span ? snapshot.source.slice(span[0], Math.min(span[0] + 120, span[1])).split('\n')[0] : id
  }
  return <section aria-label="Outline preview" className="tex-outline-changes">
    {moved.length + deleted.length + inserted.length > 0 && <><strong>Structural changes</strong><ul>
      {moved.map(m => <li key={m.id}>Move {label(m.id)} → {label(m.parent)}</li>)}
      {deleted.map(id => <li key={id}>Delete {label(id)}</li>)}
      {inserted.map(r => <li key={r.line}>Insert {r.text}</li>)}
    </ul></>}
    {groups.map(([title, changes]) => {
      return changes.length > 0 && <div key={title}><strong>{title}</strong><ul>{changes.map(c =>
        <li key={c.id}><WordDiff before={c.before} after={c.after} /></li>)}</ul></div>
    })}
    {report.errors.map(message => <div key={message} role="alert">{message}</div>)}
    {report.ok && !moved.length && !deleted.length && !inserted.length && !report.textEdits.length && 'No source changes.'}
  </section>
}

interface OutlineTarget { endpoint: string; file: string; editedBy: string }

// Source panels can remount when a build replaces the rendered document.
// An opened draft lives until its own Close action, including across a build.
export function openTexOutline(target: OutlineTarget) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  root.render(<TexOutlineView {...target} onClose={() => { root.unmount(); host.remove() }} />)
}

export function TexOutlineView({ endpoint, file, editedBy, onClose }: OutlineTarget & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const revision = useRef('')
  const [scope, setScope] = useState('')
  const [depth, setDepth] = useState(3)
  const [reload, setReload] = useState(0)
  const [snapshot, setSnapshot] = useState<TexOutlineSnapshot | null>(null)
  const [lock, setLock] = useState<Lock>('moves')
  const [draft, setDraft] = useState('')
  const [preview, setPreview] = useState<{ draft: string; report: Report } | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [stale, setStale] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  useEffect(() => {
    const abort = new AbortController()
    setSnapshot(null); setPreview(null); setNotice(''); setStale(''); setSubmitted(false); setLoadError('')
    const query = new URLSearchParams({ file, depth: String(depth), editor: '1' })
    if (revision.current) query.set('revision', revision.current)
    if (scope) query.set('section', scope)
    void (async () => {
      try {
        const res = await fetch(endpoint + '?' + query, { signal: abort.signal })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status)
        if (!abort.signal.aborted) {
          revision.current = data.meta.expectedRevision
          setSnapshot(data); setDraft(data.body); setLock(data.meta.lock)
        }
      } catch (e) { if (!abort.signal.aborted) setLoadError(String(e instanceof Error ? e.message : e)) }
    })()
    return () => abort.abort()
  }, [endpoint, file, scope, depth, reload])

  const dirty = snapshot && !submitted && draft !== snapshot.body
  const mayDiscard = () => !busy && (!dirty || window.confirm('Discard the edited outline draft?'))
  const close = () => { if (mayDiscard()) onClose() }
  const report = preview?.draft === draft ? preview.report : null
  async function run(action: 'preview' | 'commit') {
    if (!snapshot || busy) return
    setBusy(action); setNotice('')
    try {
      const res = await fetch(endpoint + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: formatTexOutlineFile({ ...snapshot.meta, lock }, draft), editedBy }),
      })
      const data = await res.json()
      if (res.status === 409) {
        setStale('The source changed. Your draft is still open. ' + (data.error || 'Revision conflict.'))
      } else if (action === 'preview' && data.structural) {
        setPreview({ draft, report: data })
      } else if (!res.ok || !data.ok) {
        throw new Error(data.error || 'HTTP ' + res.status)
      } else if (data.status === 'submitted' && data.revision) {
        setSubmitted(true); setNotice('Submitted revision ' + data.revision + '.')
      } else setNotice(data.status || 'The server returned no submission receipt.')
    } catch (e) { setNotice(e instanceof Error ? e.message : String(e)) }
    finally { setBusy('') }
  }

  return <dialog ref={dialog} closedby="none" className="tex-outline-dialog" aria-label="TeX outline"
    onCancel={e => e.preventDefault()} onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.key === 'Escape' && !(e.target as Element).closest('.cm-editor')) { e.preventDefault(); close() }
    }}>
    <header><strong>TeX outline</strong><span>{file}</span><button type="button" onClick={close} disabled={!!busy}>Close</button></header>
    <div className="tex-outline-controls">
      <label>Scope <select value={scope} disabled={!snapshot || !!busy} onChange={e => {
        if (mayDiscard()) { setScope(e.target.value); setDepth(e.target.value ? 4 : 3) }
      }}>
        <option value="">Whole file</option>
        {snapshot?.sections.map(s => <option key={s.value} value={s.value}>{s.rank === 2 ? '　' : ''}{s.title}</option>)}
      </select></label>
      <label>Depth <select value={depth} disabled={!!busy} onChange={e => { if (mayDiscard()) setDepth(Number(e.target.value)) }}>
        {depths.map((d, i) => <option key={d} value={i + 1}>{i + 1} · {d}</option>)}
      </select></label>
      <label><input type="checkbox" checked={lock === 'moves'} disabled={!snapshot || !!busy || submitted}
        onChange={e => {
          const next = e.target.checked ? 'moves' : 'none'
          setLock(next); setDraft(setLineLocks(draft, next)); setPreview(null)
        }} /> Lock text for moves</label>
    </div>
    {snapshot ? <TexOutlineEdit snapshot={snapshot} draft={draft} onChange={setDraft} readOnly={busy === 'commit' || submitted} />
      : <p role="status">{loadError || 'Loading outline…'}</p>}
    {report && snapshot && <Changes report={report} snapshot={snapshot} />}
    {stale && <p role="alert">{stale}</p>}
    {notice && <p role="status">{notice}</p>}
    <footer>
      {(loadError || stale || submitted) && <button onClick={() => {
        if (mayDiscard()) { revision.current = ''; setScope(''); setDepth(3); setReload(reload + 1) }
      }}>Open current source</button>}
      <button disabled={!snapshot || !!busy || submitted} onClick={() => void run('preview')}>{busy === 'preview' ? 'Previewing…' : 'Preview'}</button>
      <button disabled={!report?.ok || !dirty || !!busy || !!stale || submitted ||
        !(report.structural.moved.length || report.structural.inserted.length || report.structural.deleted.length || report.textEdits.length)}
        onClick={() => void run('commit')}>{busy === 'commit' ? 'Submitting…' : 'Commit'}</button>
    </footer>
  </dialog>
}
