import { sameCaptureIdentity } from '../../shared/private-page-capture.mjs'
import { assertRecordedPdfResources } from '../sticky/pdfAssets'
import type { HtmlSnapshot } from '../sticky/htmlSnapshot'
import { readClassroomToken } from './classroomToken'

export interface CaptureIdentity {
  documentKey: string; file: string; resolvedFile: string; pageSha256: string; build: Record<string, unknown> | null
}
export type CapturedPage = HtmlSnapshot & { answerIds: string[] }

/** A single request scoped to one already-loaded, isolated private reader. */
export function capturePrivatePage(frame: HTMLIFrameElement, identity: CaptureIdentity, signal: AbortSignal): Promise<CapturedPage> {
  const expected = new URL(frame.src, window.location.href)
  const target = frame.contentWindow
  if (!target || !frame.isConnected) return Promise.reject(new Error('The submitted page reader closed before capture.'))
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error: Error | null, value?: CapturedPage) => {
      if (settled) return
      settled = true; clearTimeout(timer); observer.disconnect()
      signal.removeEventListener('abort', cancelled); frame.removeEventListener('load', navigated); window.removeEventListener('message', receive)
      if (error) reject(error); else resolve(value!)
    }
    const cancelled = () => finish(new Error(`Capture of submitted page ${identity.file} was cancelled.`))
    const navigated = () => finish(new Error(`Submitted page ${identity.file} navigated during capture. No complete PDF was produced.`))
    const observer = new MutationObserver(() => { if (!frame.isConnected || frame.src !== expected.href) navigated() })
    const timer = setTimeout(() => finish(new Error(`Submitted page ${identity.file} did not provide a complete authorized snapshot before timeout. No complete PDF was produced.`)), 60000)
    function receive(event: MessageEvent) {
      const data = event.data
      if (event.source !== target || event.origin !== expected.origin || data?.type !== 'tlda-private-page-captured' || data.version !== 1 || data.requestId !== requestId) return
      if (frame.contentWindow !== target || !frame.isConnected || frame.src !== expected.href || !sameCaptureIdentity(data.identity, identity)) {
        finish(new Error(`Submitted page ${identity.file} no longer matches the prepared export. No complete PDF was produced.`)); return
      }
      if (data.ok !== true) {
        let detail = typeof data.error === 'string' ? data.error.slice(0, 1000) : 'The private reader could not capture this page.'
        for (const secret of [readClassroomToken(), ...['token', 'classroomToken', 'access_token'].map(key => expected.searchParams.get(key))]) {
          if (secret && (detail.includes(secret) || detail.includes(encodeURIComponent(secret)))) detail = 'The private reader could not capture this page without transport credentials.'
        }
        finish(new Error(`Submitted page ${identity.file}: ${detail} No complete PDF was produced.`)); return
      }
      try {
        const snapshot = data.snapshot as CapturedPage
        if (!snapshot || typeof snapshot.html !== 'string' || !Array.isArray(snapshot.linked) || snapshot.linked.length
          || !Array.isArray(snapshot.answerIds) || snapshot.answerIds.some(id => typeof id !== 'string')
          || !Number.isFinite(snapshot.cssW) || !Number.isFinite(snapshot.cssH) || snapshot.cssW <= 0 || snapshot.cssH <= 0) throw new Error('Invalid snapshot')
        assertRecordedPdfResources(snapshot.html)
        const parsed = new DOMParser().parseFromString(snapshot.html, 'text/html')
        if (parsed.querySelector('script,form,input,textarea,select,iframe,object,embed,base,meta,link')) throw new Error('Active or linked snapshot content')
        for (const element of parsed.querySelectorAll('*')) {
          for (const attr of element.attributes) {
            if (/^on/i.test(attr.name) || ['srcdoc', 'action', 'formaction'].includes(attr.name.toLowerCase())) throw new Error('Active snapshot attribute')
            if (['src', 'href', 'xlink:href'].includes(attr.name.toLowerCase()) && !/^(data:|#)/i.test(attr.value)) throw new Error('Uncarried transport URL')
          }
        }
        const token = readClassroomToken()
        if (token && (snapshot.html.includes(token) || snapshot.html.includes(encodeURIComponent(token)))) throw new Error('Transport credential')
        if (snapshot.answerIds.some(id => !parsed.getElementById(id))) throw new Error('Missing answer anchor')
        finish(null, snapshot)
      } catch { finish(new Error(`Submitted page ${identity.file} returned incomplete or non-inert content. No complete PDF was produced.`)) }
    }
    window.addEventListener('message', receive)
    frame.addEventListener('load', navigated)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    observer.observe(frame, { attributes: true, attributeFilter: ['src'] })
    signal.addEventListener('abort', cancelled, { once: true })
    if (signal.aborted) { cancelled(); return }
    target.postMessage({ type: 'tlda-private-page-capture', version: 1, requestId, identity }, expected.origin)
  })
}
