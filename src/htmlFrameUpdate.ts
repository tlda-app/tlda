type ReadingAnchor = { id: string; tag: string; text: string; top: number }

function anchorAt(frame: HTMLIFrameElement, y: number): ReadingAnchor | null {
  const doc = frame.contentDocument
  if (!doc) return null
  const root = doc.querySelector('.reveal .slides, main.content, main, article') || doc.body
  const candidates = Array.from(root.querySelectorAll('p, li, h1, h2, h3, h4, pre'))
    .filter(node => node.getBoundingClientRect().height > 0 && node.textContent?.trim())
  candidates.sort((a, b) => Math.abs(a.getBoundingClientRect().top - y) - Math.abs(b.getBoundingClientRect().top - y))
  const node = candidates[0]
  return node ? { id: node.id, tag: node.tagName, text: node.textContent || '', top: node.getBoundingClientRect().top } : null
}

function anchorDelta(frame: HTMLIFrameElement, anchor: ReadingAnchor | null): number {
  const doc = frame.contentDocument
  if (!anchor || !doc) return 0
  const node = (anchor.id && doc.getElementById(anchor.id))
    || Array.from(doc.getElementsByTagName(anchor.tag)).find(node => node.textContent === anchor.text)
  return node ? node.getBoundingClientRect().top - anchor.top : 0
}

/** One live frame, and at most one replacement being prepared behind it. */
export function createHtmlFrameController(host: HTMLElement, options: {
  onCommit: (frame: HTMLIFrameElement, delta: number) => void
  onError: (url: string, error: string) => void
  isFailed: (frame: HTMLIFrameElement) => boolean
  anchorY: (frame: HTMLIFrameElement) => number
}) {
  let active: HTMLIFrameElement | null = null
  let staging: HTMLIFrameElement | null = null
  let generation = 0
  let wanted = ''
  let disposed = false
  const document = host.ownerDocument
  const view = document.defaultView
  // Startup reports can arrive while the visible frame still owns the shape.
  // Retain only the latest geometry/state report, never navigation or gestures.
  const reportTypes = new Set(['tlda-resize', 'tlda-headings', 'tlda-scrolly-regions', 'tlda-figures', 'tlda-mermaid-diagrams', 'tlda-fragment-state', 'tlda-slide-ready', 'tlda-slide-background', 'tlda-deck-extent'])
  const reports = new Map<string, MessageEvent>()
  function rememberReport(event: MessageEvent) {
    if (!staging || !reportTypes.has(event.data?.type)) return
    try { if (event.source === staging.contentWindow) reports.set(event.data.type, event) } catch { /* Unreadable frames have no replayable reports. */ }
  }
  view?.addEventListener('message', rememberReport)
  function discardStaging() { staging?.remove(); staging = null; reports.clear() }
  async function setUrl(url: string) {
    if (disposed || url === wanted) return
    wanted = url
    const gen = ++generation
    discardStaging()
    const isCurrent = () => !disposed && gen === generation
    if (!isCurrent()) return
    const frame = document.createElement('iframe')
    frame.scrolling = 'no'
    frame.allow = 'cross-origin-isolated'
    frame.style.cssText = 'width:100%;height:100%;border:none;background:transparent;display:block;position:absolute;inset:0;'
    if (active) { frame.style.visibility = 'hidden'; frame.style.pointerEvents = 'none' }
    const ready = new Promise<void>((resolve, reject) => {
      frame.addEventListener('load', () => resolve(), { once: true })
      frame.addEventListener('error', () => reject(new Error('Document load failed')), { once: true })
    })
    staging = frame
    frame.src = url
    host.appendChild(frame)
    try {
      await ready
      if (!isCurrent()) return
      if (options.isFailed(frame)) throw new Error('The server returned an error document')
      try { await frame.contentDocument?.fonts?.ready } catch { /* Cross-origin documents cannot expose readiness details. */ }
      if (!isCurrent()) return
      const previous = active
      let delta = 0
      try {
        // Preserve reading position only for a rebuild of this document.
        const identity = (value: string) => { const u = new URL(value, document.baseURI); u.searchParams.delete('_tldaReload'); return u.href }
        if (previous && identity(previous.src) === identity(url)) {
          delta = anchorDelta(frame, anchorAt(previous, options.anchorY(previous)))
        }
      } catch { /* Anchor matching is optional for cross-origin navigation. */ }
      frame.style.visibility = ''
      frame.style.pointerEvents = ''
      active = frame
      staging = null
      options.onCommit(frame, delta)
      const startupReports = [...reports.values()]
      reports.clear()
      for (const event of startupReports) view?.dispatchEvent(event)
      // New bridges can also refresh figure/heading positions on demand.
      try { frame.contentWindow?.postMessage({ type: 'tlda-request-figures' }, '*') } catch { /* Optional refresh must not reject a loaded page. */ }
      frame.addEventListener('load', () => {
        if (disposed || active !== frame) return
        options.onCommit(frame, 0)
      })
      previous?.remove()
    } catch (error) {
      if (isCurrent()) {
        if (!active) {
          // Initial opens retain the existing named error-placeholder path.
          active = frame
          staging = null
          options.onCommit(frame, 0)
        } else {
          discardStaging()
          options.onError(url, String(error))
        }
      }
    } finally {
      if (!isCurrent()) frame.remove()
    }
  }
  return {
    setUrl,
    getFrame: () => active,
    dispose() { disposed = true; ++generation; view?.removeEventListener('message', rememberReport); discardStaging(); active?.remove(); active = null },
  }
}
