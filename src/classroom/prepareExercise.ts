import { PRIVATE_PAGE_IDENTITY_HEADER, sameCaptureIdentity } from '../../shared/private-page-capture.mjs'
import { assertRecordedPdfResources } from '../sticky/pdfAssets'
import type { HtmlSnapshot } from '../sticky/htmlSnapshot'
import type { CaptureIdentity } from './privatePageCapture'
import { isPrivateTransportUrl, privateCredentials } from './privateTransport'
import { preparePdfAnswer } from './preparePdfAnswer'

export interface PreparedExercise {
  snapshot: HtmlSnapshot
  rect: { x: number; y: number; w: number; h: number }
}

/** Obtain the server's pinned page identity, never infer it from a live project. */
export async function exercisePageIdentity(url: string, signal: AbortSignal): Promise<CaptureIdentity> {
  if (!isPrivateTransportUrl(url)) throw new Error('The exercise page is outside the configured Classroom backend.')
  const response = await fetch(url, { credentials: privateCredentials(url), signal, redirect: 'error' })
  if (!response.ok) throw new Error(`The exercise page returned HTTP ${response.status}.`)
  let identity: CaptureIdentity
  try { identity = JSON.parse(response.headers.get(PRIVATE_PAGE_IDENTITY_HEADER) || '') }
  catch { throw new Error('The exercise page has no admitted server identity.') }
  const page = new URL(url, window.location.href)
  if (page.search || page.hash || page.username || page.password
    || decodeURIComponent(page.pathname) !== `/docs/${identity.documentKey}/${identity.file}`
    || !/^[a-f0-9]{64}$/.test(identity.pageSha256)) throw new Error('The exercise identity does not name this page.')
  return identity
}

/** One correlated request to this exact admitted reader frame. No DOM access. */
export function prepareExercise(frame: HTMLIFrameElement, identity: CaptureIdentity, exerciseId: string, signal: AbortSignal): Promise<PreparedExercise> {
  const url = new URL(frame.src, window.location.href)
  if (!isPrivateTransportUrl(url.href) || decodeURIComponent(url.pathname) !== `/docs/${identity.documentKey}/${identity.file}`)
    return Promise.reject(new Error('The selected frame is not the admitted exercise page.'))
  const source = frame.contentWindow
  if (!source) return Promise.reject(new Error('The exercise reader is unavailable.'))
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const rendering = new AbortController()
    let finished = false, preparing = false
    const request = { type: 'tlda-private-exercise-prepare', version: 1, requestId, identity, exerciseId, carryPdfPages: true }
    const finish = (error?: Error, value?: PreparedExercise) => {
      if (finished) return
      finished = true; clearTimeout(timer)
      window.removeEventListener('message', receive); signal.removeEventListener('abort', cancel)
      frame.removeEventListener('load', changed)
      if (error) { rendering.abort(); source.postMessage({ ...request, cancel: true }, url.origin); reject(error) }
      else resolve(value!)
    }
    const cancel = () => finish(new Error('Exercise preparation was cancelled.'))
    const changed = () => finish(new Error('The exercise reader navigated during preparation.'))
    const timer = setTimeout(() => finish(new Error('Exercise preparation timed out.')), 35000)
    const receive = async (event: MessageEvent) => {
      const value = event.data
      if (event.source !== source || event.origin !== url.origin || value?.type !== 'tlda-private-exercise-prepared'
        || value.version !== 1 || value.requestId !== requestId) return
      if (!sameCaptureIdentity(value.identity, identity) || value.exerciseId !== exerciseId)
        return finish(new Error('The prepared exercise no longer matches this page.'))
      if (!value.ok) return finish(new Error(value.error || 'The exercise could not be prepared.'))
      if (preparing || finished) return
      preparing = true
      try {
        const { snapshot, rect } = value
        if (!snapshot || typeof snapshot.html !== 'string' || snapshot.linked?.length !== 0
          || !Number.isFinite(snapshot.cssW) || snapshot.cssW <= 0 || !Number.isFinite(snapshot.cssH) || snapshot.cssH <= 0
          || !rect || !['x', 'y', 'w', 'h'].every(key => Number.isFinite(rect[key])) || rect.w <= 0 || rect.h <= 0)
          throw new Error('The exercise returned incomplete carried content or geometry.')
        assertRecordedPdfResources(snapshot.html)
        const carried = await preparePdfAnswer(snapshot, value.pdfs, rendering.signal)
        finish(undefined, { snapshot: carried, rect })
      } catch (error) { finish(error as Error) }
    }
    window.addEventListener('message', receive); signal.addEventListener('abort', cancel, { once: true })
    frame.addEventListener('load', changed, { once: true })
    if (signal.aborted) cancel()
    else source.postMessage(request, url.origin)
  })
}
