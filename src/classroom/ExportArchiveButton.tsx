import { useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import { readClassroomToken } from './classroomToken'
import { privateCredentials } from './privateTransport'

export function ExportArchiveButton({ courseId, assignmentId }: { courseId?: string; assignmentId?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const download = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const token = readClassroomToken()
      const path = assignmentId
        ? `/assignments/${encodeURIComponent(assignmentId)}/mine/export`
        : `/courses/${encodeURIComponent(courseId!)}/export`
      const endpoint = `${DATABASE_HTTP}/api/classroom${path}`
      const response = await fetch(endpoint, {
        credentials: privateCredentials(endpoint), headers: token ? { 'x-tlda-student-token': token } : {},
      })
      if (!response.ok) throw new Error((await response.json()).error || `Download failed (${response.status})`)
      if (!response.headers.get('content-type')?.includes('application/zip')) throw new Error('The server did not return an export archive.')
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = url
      link.download = assignmentId ? `${assignmentId}-my-work.zip` : `${courseId}-submissions.zip`
      link.click()
      requestAnimationFrame(() => URL.revokeObjectURL(url))
    } catch (failure) {
      setError((failure as Error).message)
    } finally { setBusy(false) }
  }
  return <>
    <button type="button" disabled={busy} onClick={() => void download()}>
      {busy ? 'Preparing download…' : assignmentId ? 'Download source and feedback files' : 'Export submission and feedback files'}
    </button>
    {error && <span className="classroomError" role="alert">{error}</span>}
  </>
}
