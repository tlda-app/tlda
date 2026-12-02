import { useEffect, useRef, useState } from 'react'
import { STORE_HTTP } from './activeConfig'

/**
 * "Post" in the document panel's tab row: an operator posts the item they are
 * viewing to the class site (server/routes/course-site-post.mjs).
 *
 * Quiet by design (Skip, 2026-12-02: "please don't create something
 * disruptive"): one small item that renders only when the server says this
 * viewer may post this project. The first click only asks — "Post to course
 * site?" for five seconds — and only a second click on the same item posts. It
 * then reads Posting…, and its outcome shows in the same place for half a
 * minute: LIVE links to the page, NOT LIVE to the Pages run, the reason in the
 * tooltip. No banner, no popup, nothing automatic.
 */
type Phase =
  | { kind: 'idle' }
  | { kind: 'confirm' }
  | { kind: 'running'; deploying: boolean }
  | { kind: 'done'; label: string; href: string | null; title: string; ok: boolean }

const CONFIRM_MS = 5000
const RESULT_MS = 30000
const POLL_MS = 3000

type PostStatus = { state: string; line?: string; pages?: string[]; runUrl?: string | null; rows?: string[]; finishedAt?: number | null }

export function outcomeOf(status: PostStatus): Extract<Phase, { kind: 'done' }> {
  const line = status.line || ''
  if (status.state === 'live') {
    const rows = status.rows?.length ? `\n${status.rows.join('\n')}` : ''
    return { kind: 'done', ok: true, label: 'LIVE ↗', href: status.pages?.[0] || status.runUrl || null, title: line + rows }
  }
  if (status.state === 'not-live') return { kind: 'done', ok: false, label: 'NOT LIVE ↗', href: status.runUrl || null, title: line }
  if (status.state === 'unchanged') return { kind: 'done', ok: true, label: 'Already posted', href: null, title: line }
  if (status.state === 'pushed-unchecked') return { kind: 'done', ok: false, label: 'Pushed, unchecked', href: null, title: line }
  return { kind: 'done', ok: false, label: 'Not posted', href: null, title: line || 'The post failed.' }
}

export function CourseSitePost({ project }: { project: string }) {
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const base = `${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/course-site-post`

  useEffect(() => {
    let live = true
    fetch(base).then(r => r.ok ? r.json() : null).then(answer => { if (live) setAvailable(answer?.available === true) }).catch(() => {})
    return () => { live = false }
  }, [base])
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const after = (ms: number, next: () => void) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(next, ms)
  }

  async function post() {
    setPhase({ kind: 'running', deploying: false })
    try {
      const started = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const job = await started.json()
      if (!started.ok) throw new Error(job.error || `HTTP ${started.status}`)
      const statusUrl = `${base}/${encodeURIComponent(job.job)}?daemon=${encodeURIComponent(job.daemon)}`
      for (;;) {
        await new Promise(done => setTimeout(done, POLL_MS))
        const response = await fetch(statusUrl)
        const status: PostStatus & { error?: string } = await response.json()
        if (!response.ok) throw new Error(status.error || `HTTP ${response.status}`)
        if (status.finishedAt) { setPhase(outcomeOf(status)); break }
        setPhase({ kind: 'running', deploying: status.state === 'deploying' })
      }
    } catch (error) {
      setPhase({ kind: 'done', ok: false, label: 'Not posted', href: null, title: error instanceof Error ? error.message : String(error) })
    }
    after(RESULT_MS, () => setPhase({ kind: 'idle' }))
  }

  if (!available) return null
  const className = 'doc-panel-tab doc-panel-tab--post'
  if (phase.kind === 'running') {
    return <span className={`${className} doc-panel-tab--post-running`} role="status">{phase.deploying ? 'Waiting for Pages…' : 'Posting…'}</span>
  }
  if (phase.kind === 'done') {
    const look = `${className} ${phase.ok ? 'doc-panel-tab--post-live' : 'doc-panel-tab--post-failed'}`
    return phase.href
      ? <a className={look} href={phase.href} target="_blank" rel="noreferrer" title={phase.title} role="status">{phase.label}</a>
      : <span className={look} title={phase.title} role="status">{phase.label}</span>
  }
  return (
    <button type="button" className={`${className}${phase.kind === 'confirm' ? ' doc-panel-tab--post-confirm' : ''}`}
      title={phase.kind === 'confirm' ? `Click again to post ${project} to the course site` : `Post ${project} to the course site`}
      onClick={() => {
        if (phase.kind === 'confirm') { if (timer.current) clearTimeout(timer.current); void post(); return }
        setPhase({ kind: 'confirm' })
        after(CONFIRM_MS, () => setPhase({ kind: 'idle' }))
      }}>
      {phase.kind === 'confirm' ? 'Post to course site?' : 'Post'}
    </button>
  )
}
