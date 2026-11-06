import { useEffect, useRef, useState } from 'react'

export function ProjectNameControls({ project, title, apiBase, onTitleChanged, onComplete, completionBusy }: {
  project: string
  title: string
  apiBase: string
  onTitleChanged: (title: string) => void
  onComplete?: () => void
  completionBusy?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(title)
  const [sourceDir, setSourceDir] = useState('')
  const [bindingId, setBindingId] = useState('')
  const [directoryName, setDirectoryName] = useState('')
  const [directoryError, setDirectoryError] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const base = `${apiBase}/api/projects/${encodeURIComponent(project)}`

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    fetch(`${base}/directory`, { signal: controller.signal })
      .then(async response => {
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
        setSourceDir(result.sourceDir)
        setBindingId(result.bindingId)
        setDirectoryName(result.directoryName)
      })
      .catch(error => { if (error.name !== 'AbortError') setDirectoryError(error.message) })
    return () => controller.abort()
  }, [open, base])

  async function save(kind: 'title' | 'directory') {
    setBusy(true)
    setMessage('')
    try {
      const response = await fetch(`${base}/${kind}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kind === 'title' ? { title: name } : { directoryName, expectedSourceDir: sourceDir, bindingId }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
      if (kind === 'title') {
        onTitleChanged(result.title)
        setMessage('Project name saved.')
      } else {
        setSourceDir(result.sourceDir)
        setDirectoryName(result.sourceDir.split('/').pop() || '')
        setMessage(`Directory renamed to ${result.sourceDir}.`)
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  return <>
    <button type="button" className="project-row-action" title={onComplete ? 'Project settings' : 'Rename project or directory'}
      aria-label={`Rename ${title}`} onClick={event => {
        event.stopPropagation()
        setName(title)
        setMessage('')
        setSourceDir('')
        setBindingId('')
        setDirectoryName('')
        setDirectoryError('')
        setOpen(true)
        dialog.current?.showModal()
      }}>⋯</button>
    <dialog ref={dialog} className="project-name-dialog" aria-label={`Project settings for ${title}`}
      onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}
      onClose={() => setOpen(false)} onCancel={event => { if (busy) event.preventDefault() }}>
      <form onSubmit={event => { event.preventDefault(); void save('title') }}>
        <label>Project name<input aria-label="Project name" value={name} required disabled={busy}
          onChange={event => setName(event.target.value)} /></label>
        <button type="submit" disabled={busy || !name.trim()}>Save project name</button>
      </form>
      <form onSubmit={event => { event.preventDefault(); void save('directory') }}>
        <label>Directory name<input aria-label="Directory name" value={directoryName} required disabled={busy || !sourceDir}
          onChange={event => setDirectoryName(event.target.value)} /></label>
        {sourceDir && <p className="project-name-path">{sourceDir}</p>}
        {directoryError && <p role="status">{directoryError}</p>}
        <button type="submit" disabled={busy || !sourceDir || !directoryName.trim()}>Rename directory</button>
      </form>
      <p role="status" aria-live="polite">{busy ? 'Saving…' : message}</p>
      {onComplete && <button type="button" disabled={busy || completionBusy}
        title="Keep this item's page in the book after its branch has been merged into course main"
        onClick={() => { dialog.current?.close(); onComplete() }}>Complete book item</button>}
      <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>Close</button>
    </dialog>
  </>
}
