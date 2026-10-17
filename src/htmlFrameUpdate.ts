/** One live frame, and at most one replacement being prepared behind it. */
export function createHtmlFrameController(host: HTMLElement, options: {
  onCommit: (frame: HTMLIFrameElement, mode: 'load' | 'patch', delta: number) => void
  onError: (url: string, error: string) => void
  isFailed: (frame: HTMLIFrameElement) => boolean
  anchorY: (frame: HTMLIFrameElement) => number
}) {
  let active: HTMLIFrameElement | null = null
  let staging: HTMLIFrameElement | null = null
  let request: AbortController | null = null
  let generation = 0
  let wanted = ''
  let disposed = false
  const document = host.ownerDocument
  function discardStaging() { staging?.remove(); staging = null }
  async function setUrl(url: string) {
    if (disposed || url === wanted) return
    wanted = url
    const gen = ++generation
    request?.abort()
    discardStaging()
    const isCurrent = () => !disposed && gen === generation
    if (active) {
      try {
        const old = new URL(active.getAttribute('data-tlda-loaded-url') || active.src, document.baseURI)
        const next = new URL(url, document.baseURI)
        const withoutReload = (u: URL) => { const copy = new URL(u); copy.searchParams.delete('_tldaReload'); return copy.href }
        let updater: any = null
        try { updater = (active.contentWindow as any)?.__tldaHtmlUpdate } catch { /* Cross-origin pages use buffered navigation. */ }
        if (updater && withoutReload(old) === withoutReload(next)) {
          request = new AbortController()
          const response = await fetch(url, { signal: request.signal, credentials: 'include', cache: 'no-store' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const html = await response.text()
          if (!isCurrent()) return
          // Unsupported or malformed patch metadata takes the buffered path.
          const result = await updater.apply(html, { isCurrent, anchorY: () => options.anchorY(active!) }).catch(() => ({ applied: false }))
          if (!isCurrent()) return
          if (result.applied) {
            active.setAttribute('data-tlda-loaded-url', url)
            options.onCommit(active, 'patch', result.anchorDelta || 0)
            return
          }
        }
      } catch (error) {
        if (!isCurrent()) return
        // A failed fetch is not permission to replace the visible page with
        // an error document. Keep it and report the actual failure.
        options.onError(url, String(error))
        return
      }
    }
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
      await frame.contentDocument?.fonts?.ready
      if (!isCurrent()) return
      const previous = active
      const anchor = (previous?.contentWindow as any)?.__tldaHtmlUpdate?.anchorAt(options.anchorY(previous!))
      const delta = (frame.contentWindow as any)?.__tldaHtmlUpdate?.anchorDelta(anchor) || 0
      frame.style.visibility = ''
      frame.style.pointerEvents = ''
      frame.setAttribute('data-tlda-loaded-url', url)
      active = frame
      staging = null
      options.onCommit(frame, 'load', delta)
      frame.addEventListener('load', () => {
        if (disposed || active !== frame) return
        frame.removeAttribute('data-tlda-loaded-url')
        options.onCommit(frame, 'load', 0)
      })
      previous?.remove()
    } catch (error) {
      if (isCurrent()) {
        if (!active) {
          // Initial opens retain the existing named error-placeholder path.
          active = frame
          staging = null
          options.onCommit(frame, 'load', 0)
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
    dispose() { disposed = true; ++generation; request?.abort(); discardStaging(); active?.remove(); active = null },
  }
}
