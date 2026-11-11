import { htmlPerfFrameRole, tagPerfFrame } from './longTaskFrameRole'

/** Where a deck frame is: the slide's address and how many of its fragments are showing. */
export type FrameAddress = { indexh: number; indexv: number; current: number }

/** One live frame, and at most one replacement being prepared behind it. */
export function createHtmlFrameController(host: HTMLElement, options: {
  /**
   * A frame is now the visible one. `swapped`: this load was the controller's
   * swap, which took a place from the outgoing frame and settled the frame
   * there, confirmed or not (settling is bounded and reveals regardless).
   */
  onCommit: (frame: HTMLIFrameElement, swapped: boolean) => void
  onError: (url: string, error: string) => void
  isFailed: (frame: HTMLIFrameElement) => boolean
  /**
   * Where the outgoing frame is, when `url` is a reload of the document it is
   * showing. The replacement is brought to that address while it is still
   * hidden and revealed once it reports being there, so a reader never sees it
   * on its first slide. Null, or absent, reveals it as soon as it has loaded.
   */
  address?: (url: string) => FrameAddress | null
  /** How long to wait for the replacement to report that address before revealing it anyway. */
  addressWaitMs?: number
  /**
   * A replacement for the visible frame `outgoing` started being prepared
   * (true), or stopped: committed, failed or set aside (false). The end names
   * the same frame as its start. Preparation covers every settle attempt. A
   * slide hover on that frame puts the deck back and lets go when one starts
   * (src/sourceSlideHover.ts).
   */
  onStaging?: (preparing: boolean, outgoing: HTMLIFrameElement) => void
  /**
   * Resolves when the outgoing frame is ready to be read for the place to
   * settle its replacement at: anything the app sent it has been carried out
   * (a slide hover's return, src/sourceSlideHover.ts). Bounded by its giver.
   */
  beforeTarget?: (outgoing: HTMLIFrameElement) => Promise<void>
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
  const reportTypes = new Set(['tlda-resize', 'tlda-headings', 'tlda-scrolly-regions', 'tlda-figures', 'tlda-mermaid-diagrams', 'tlda-fragment-state', 'tlda-slide-ready', 'tlda-slide-background', 'tlda-deck-extent', 'tlda-doc-health'])
  const reports = new Map<string, MessageEvent>()
  function rememberReport(event: MessageEvent) {
    if (!staging || !reportTypes.has(event.data?.type)) return
    try { if (event.source === staging.contentWindow) reports.set(event.data.type, event) } catch { /* Unreadable frames have no replayable reports. */ }
  }
  view?.addEventListener('message', rememberReport)
  // The visible frame onStaging(true) was said for, while its replacement is prepared.
  let announced: HTMLIFrameElement | null = null
  function stagingEnded() {
    const outgoing = announced
    announced = null
    if (outgoing) options.onStaging?.(false, outgoing)
  }
  function discardStaging() { staging?.remove(); staging = null; reports.clear(); stagingEnded() }
  // Address a hidden frame and wait for its own report of being there. The
  // message is repeated because the frame's bridge may not be listening yet,
  // and the wait is bounded so a frame that never answers is still revealed.
  function settleAt(frame: HTMLIFrameElement, want: FrameAddress): Promise<void> {
    return new Promise<void>(resolve => {
      const post = () => {
        try {
          frame.contentWindow?.postMessage({ type: 'tlda-slide-goto', indexh: want.indexh, indexv: want.indexv }, '*')
          frame.contentWindow?.postMessage({ type: 'tlda-fragment-goto', indexh: want.indexh, indexv: want.indexv, current: want.current }, '*')
        } catch { /* An unreadable frame cannot be addressed; the wait below still ends. */ }
      }
      let timer: ReturnType<typeof setInterval> | undefined
      let limit: ReturnType<typeof setTimeout> | undefined
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        clearInterval(timer)
        clearTimeout(limit)
        view?.removeEventListener('message', onMessage)
        resolve()
      }
      const onMessage = (event: MessageEvent) => {
        const data = event.data
        if (data?.type !== 'tlda-fragment-state') return
        let fromFrame = false
        try { fromFrame = !!frame.contentWindow && event.source === frame.contentWindow } catch { /* Unreadable: not this frame. */ }
        if (!fromFrame) return
        // Finish in a later task, not here: the continuation replays this very
        // report to the page after commit, and a microtask would run it while
        // the report is still being dispatched, which the browser refuses.
        if (Number(data.indexh) === want.indexh && (Number(data.indexv) || 0) === want.indexv && (Number(data.current) || 0) === want.current) setTimeout(finish, 0)
      }
      view?.addEventListener('message', onMessage)
      timer = setInterval(post, 250)
      limit = setTimeout(finish, options.addressWaitMs ?? 4000)
      post()
    })
  }
  async function setUrl(url: string) {
    if (disposed || url === wanted) return
    wanted = url
    const gen = ++generation
    discardStaging()
    // Pausing an update requests the visible URL again. Cancel the hidden
    // replacement and keep that frame, its state and its loaded resources.
    if (active?.getAttribute('src') === url) return
    const isCurrent = () => !disposed && gen === generation
    if (!isCurrent()) return
    const frame = document.createElement('iframe')
    tagPerfFrame(frame, htmlPerfFrameRole(url, document.baseURI))
    frame.scrolling = 'no'
    frame.allow = 'cross-origin-isolated'
    frame.style.cssText = 'width:100%;height:100%;border:none;background:transparent;display:block;position:absolute;inset:0;'
    if (active) {
      frame.style.visibility = 'hidden'; frame.style.pointerEvents = 'none'
      announced = active
      options.onStaging?.(true, active)
    }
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
      if (active && options.beforeTarget) {
        await options.beforeTarget(active)
        if (!isCurrent()) return
      }
      const first = active ? options.address?.(url) ?? null : null
      let want = first && { ...first }
      const swapped = !!want
      // The visible frame stays usable while this one settles. Reveal only
      // once the place read from the visible frame is the place this one was
      // settled at; if the reader moved meanwhile, settle again where they
      // are now. While they keep moving, the visible frame stays, which is
      // where they are. The last read and the reveal below run in one task.
      while (want) {
        await settleAt(frame, want)
        if (!isCurrent()) return
        const now = options.address?.(url) ?? null
        if (!now || (now.indexh === want.indexh && now.indexv === want.indexv && now.current === want.current)) break
        want = { ...now }
      }
      const previous = active
      frame.style.visibility = ''
      frame.style.pointerEvents = ''
      active = frame
      staging = null
      // The replacement is already visible above the old frame, so removing
      // the old one cannot blank the page. Doing it first means every lookup
      // of "the shape's frame" during commit and the replay below sees only
      // the new frame, not the old one that precedes it in document order.
      previous?.remove()
      stagingEnded()
      options.onCommit(frame, swapped)
      const startupReports = [...reports.values()]
      reports.clear()
      for (const event of startupReports) view?.dispatchEvent(event)
      // New bridges can also refresh figure/heading positions on demand.
      try { frame.contentWindow?.postMessage({ type: 'tlda-request-figures' }, '*') } catch { /* Optional refresh must not reject a loaded page. */ }
      frame.addEventListener('load', () => {
        if (disposed || active !== frame) return
        options.onCommit(frame, false)
      })
    } catch (error) {
      if (isCurrent()) {
        if (!active) {
          // Initial opens retain the existing named error-placeholder path.
          active = frame
          staging = null
          options.onCommit(frame, false)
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
