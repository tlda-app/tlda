import { presentationRoute } from './presentationRoute.ts'

/** A workspace opens in the top-level browser, never as a document iframe. */
export function workspaceLinkHref(targetPath: string | null | undefined, anchor?: string | null): string | null {
  if (!targetPath) return null
  let url: URL
  try { url = new URL(targetPath, 'https://tlda.invalid') } catch { return null }
  const isRelativeAppRoute = url.pathname === '/' && url.searchParams.has('project')
  const isDocAppRoute = presentationRoute(url.pathname, url.search)?.mode === 'app'
  if (!isRelativeAppRoute && !isDocAppRoute) return null
  return `${targetPath.split('#', 1)[0]}${anchor ? `#${anchor.replace(/^#/, '')}` : url.hash}`
}

/**
 * How long a link navigation waits for the target chapter's anchor positions
 * after switching to it. A cold chapter iframe takes far longer than feels
 * reasonable to load and report (measured: chapter-comparing-two-groups took
 * 27.8s from click to first positions on testing over tailscale), so anything
 * under that strands the reader at the top of the chapter on a slow load.
 */
export const ANCHOR_RESOLVE_TIMEOUT_MS = 60000

/**
 * Whether an iframe element serves a given shape's document. Every instance
 * of an html-page shape — the main mount and each docview's nested mount —
 * carries the same `_tldaShape` param (measured), so the parent addresses
 * late joiners through it without DOM archaeology.
 */
export function iframeServesShapeId(iframeSrc: string | null | undefined, shapeId: string): boolean {
  if (!iframeSrc || !shapeId) return false
  return iframeSrc.includes(`_tldaShape=${shapeId}`)
}

/** The only frame surface the failure detector reads. Structural on purpose:
 * the caller passes a live iframe and the tests pass stubs. */
export type FailedLoadFrameLike = {
  readonly contentDocument?: {
    readonly contentType?: string
    readonly body?: { readonly innerText?: string } | null
  } | null
} | null | undefined

/**
 * Whether the document an html-page iframe just loaded is a server error body
 * rather than a document. The /docs route answers a missing file with 404 and
 * a JSON body, and an iframe renders that body as its whole content — the grey
 * `{"error":"Not found"}` blob — with no error event (iframe `onError` does
 * not fire for HTTP statuses). The load event is the only hook, and the
 * content type is what distinguishes the failure: same-origin frames expose
 * it, and a document is never JSON.
 */
export function isFailedDocumentLoad(iframe: FailedLoadFrameLike): boolean {
  let doc: NonNullable<NonNullable<FailedLoadFrameLike>['contentDocument']> | null = null
  try {
    doc = iframe?.contentDocument ?? null
  } catch {
    // Cross-origin or unreadable: nothing declared. Leave it alone, which is
    // today's behaviour — only a positively identified error body converts.
    return false
  }
  if (!doc) return false
  if (String(doc.contentType || '').includes('json')) return true
  try {
    const text = doc.body?.innerText?.trim() ?? ''
    if (text.startsWith('{"error"')) return true
  } catch {
    // Body unreadable after a readable document: same rule, leave it alone.
  }
  return false
}

export function htmlPageReloadUrl(url: string, timestamp: number) {
  const [base, hash = ''] = url.split('#', 2)
  const [path, query = ''] = base.split('?', 2)
  const params = new URLSearchParams(query)
  params.set('_tldaReload', String(timestamp))
  const next = `${path}?${params.toString()}`
  return hash ? `${next}#${hash}` : next
}

/**
 * The URL with the reload token removed, for comparing a shape's served URL
 * against the loader's canonical page src. The token is a cache-busting
 * nonce the reloader owns: it distinguishes one load from the next, never one
 * document from another. Treating a token-only difference as a new document
 * rewrites the shape to a URL the reloader immediately supersedes, so the
 * frame navigates twice per reload; every other URL difference still rewrites.
 */
export function withoutReloadToken(url: string): string {
  const [base, hash = ''] = String(url || '').split('#', 2)
  const [path, query = ''] = base.split('?', 2)
  if (!query) return hash ? `${base}#${hash}` : base
  const params = new URLSearchParams(query)
  params.delete('_tldaReload')
  const next = params.toString()
  const rebuilt = next ? `${path}?${next}` : path
  return hash ? `${rebuilt}#${hash}` : rebuilt
}

/** True when the two URLs name the same document apart from the reload token. */
export function sameDocumentIgnoringReloadToken(a: string, b: string): boolean {
  return withoutReloadToken(a) === withoutReloadToken(b)
}

/**
 * Whether a load is a reload of the document already on screen: the same
 * document apart from the reload token, and the token moved. A frame can come
 * up without any token (a stored URL that carries none), so either side being
 * absent is not evidence of a navigation; only a different document is.
 */
export function isSameDocumentReload(
  previous: { token: string | null; document: string } | undefined,
  token: string | null,
  src: string,
): boolean {
  return !!(previous && token !== previous.token && previous.document === withoutReloadToken(src))
}

export function htmlPageFileFromUrl(url: string, basePath: string, locationHref = window.location.href) {
  const baseUrl = new URL(basePath, locationHref)
  const pageUrl = new URL(url, locationHref)
  if (pageUrl.origin === baseUrl.origin && pageUrl.pathname.startsWith(baseUrl.pathname)) {
    return decodeURIComponent(pageUrl.pathname.slice(baseUrl.pathname.length))
  }
  return decodeURIComponent(pageUrl.pathname.replace(/^\/+/, ''))
}

export function htmlPageUrlMatchesTargetFile(url: string, targetFile: string) {
  const cleanUrl = String(url || '').split('#', 1)[0].split('?', 1)[0]
  const cleanTarget = String(targetFile || '').replace(/^\.?\//, '').split('#', 1)[0].split('?', 1)[0]
  if (!cleanUrl || !cleanTarget) return false
  // Quarto authors link chapters as `.qmd` and the built book keeps some of
  // those hrefs (measured: the course index links `chapter-bootstrap-slides.qmd`
  // while the shape serves its `.html`). Without this mapping the click matches
  // nothing and dies silently.
  const targetCandidates = new Set([
    cleanTarget,
    cleanTarget.replace(/\.(md|markdown|qmd)$/i, '.html'),
    cleanTarget.replace(/^.*\//, ''),
    cleanTarget.replace(/^.*\//, '').replace(/\.(md|markdown|qmd)$/i, '.html'),
  ])
  for (const candidate of targetCandidates) {
    if (!candidate) continue
    if (cleanUrl.endsWith('/' + candidate)) return true
    if (cleanUrl.includes('/' + candidate + '/')) return true
  }
  return false
}

export type NavigateTargetShape = {
  id: string
  props?: { url?: string }
}

/**
 * Which canvas shape a `tlda-navigate` message names: by served URL when the
 * link carries a file, by id for a same-page anchor. Null when nothing matches,
 * which the caller reports loudly rather than dropping.
 *
 * Resolution consults only the addressed target — never another shape's anchor
 * positions. A previous fallback re-targeted to whichever loaded shape held a
 * same-named anchor when the addressed chapter's positions were not yet reported
 * (measured: a Figure 29.1 click bound for chapter-comparing-two-groups landed on
 * chapter-social-pressure-experiment instead, with no page switch). Positions for
 * an unloaded chapter arrive when its iframe mounts after the switch, which the
 * caller's poll already covers.
 */
export function findNavigateTargetShape(
  shapes: readonly NavigateTargetShape[],
  targetFile: string | null | undefined,
  shapeId: string | null | undefined,
  targetPath?: string | null,
): NavigateTargetShape | null {
  if (workspaceLinkHref(targetPath)) return null
  // A fully addressed document includes its project and build. Basename
  // matching can otherwise send a historical or cross-project link to today's
  // already-open page with the same filename.
  if (targetPath?.startsWith('/docs/')) {
    const target = new URL(targetPath, 'https://tlda.invalid')
    return shapes.find(s => {
      if (!s.props?.url) return false
      const served = new URL(s.props.url, 'https://tlda.invalid')
      return served.pathname === target.pathname
        && served.searchParams.get('version') === target.searchParams.get('version')
    }) ?? null
  }
  if (targetFile) {
    return shapes.find(s => htmlPageUrlMatchesTargetFile(s.props?.url || '', targetFile)) ?? null
  }
  if (!shapeId) return null
  return shapes.find(s => s.id === shapeId) ?? null
}

/** The slice of a book collection a link needs: which project owns which course file. */
export type BookMembershipLike = {
  primary?: boolean
  members: readonly { item: string; name: string; state: string }[]
  // The book's decks, each its own project (book-collections.mjs).
  decks?: readonly { item: string; name: string; state: string }[]
}

/**
 * Where a relative link in a book member actually points, as an app document
 * path (`/docs/<project>/<course file>`), or null when no book member owns it.
 *
 * A book member's page links its siblings course-relatively, as authored
 * (`homework-random-variables-and-moments.html#variances`,
 * `../decks/georgia-oct29.html`), and those links are right on the published
 * site. In the app each member is its own project, so the same href resolved
 * against the page's `/docs/<project>/` URL names the clicking project, which
 * does not hold the file -- measured on testing 2026-11-06: from homework-06,
 * every link into Homework 4 or the georgia-oct29 deck logged "no shape matches
 * link target" and stayed put. The book's membership is what says which
 * project owns a course file, so it is the only thing consulted here; the
 * primary book is asked first. Only linked members count: an unbound or
 * mismatched member has no page to open.
 *
 * Null leaves the caller's existing behaviour in place, including for a link
 * to a file of the clicking project itself.
 */
export function bookMemberLinkPath(
  targetPath: string | null | undefined,
  sourceUrl: string | null | undefined,
  collections: readonly BookMembershipLike[],
): string | null {
  if (!targetPath || !sourceUrl || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(targetPath)) return null
  let resolved: string
  try {
    resolved = new URL(targetPath, new URL(sourceUrl, 'http://tlda.invalid')).pathname
  } catch {
    return null
  }
  const served = resolved.match(/^\/docs\/[^/]+\/(.+\.html)$/)
  if (!served) return null
  const coursePath = decodeURIComponent(served[1])
  const ordered = [...collections].sort((a, b) => Number(!!b.primary) - Number(!!a.primary))
  for (const collection of ordered) {
    const member = [...collection.members, ...(collection.decks || [])].find(m =>
      m.state === 'linked' && m.item.replace(/\.qmd$/, '.html') === coursePath)
    if (member) return `/docs/${encodeURIComponent(member.name)}/${coursePath.split('/').map(encodeURIComponent).join('/')}`
  }
  // A homework's companion `-solutions.html` is built and served in the same
  // member project as its `.qmd` (for example `homework-06-solutions.html`
  // lives in `homework-06` alongside `homework/homework-06.qmd`).
  if (coursePath.endsWith('-solutions.html')) {
    const baseCoursePath = coursePath.replace(/-solutions\.html$/, '.html')
    for (const collection of ordered) {
      const member = collection.members.find(m =>
        m.state === 'linked' && m.item.replace(/\.qmd$/, '.html') === baseCoursePath)
      if (member) return `/docs/${encodeURIComponent(member.name)}/${coursePath.split('/').map(encodeURIComponent).join('/')}`
    }
  }
  return null
}

/**
 * Resolve an in-page link (`targetPath` + `anchor`) from a document served at
 * `sourceUrl` into a `/docs/<project>/<file>.html#<anchor>` href that
 * `showAnySlidePreview` can preview, or null when the link has no previewable
 * document target. A direct anchorless document link previews its top.
 */
export function resolvePageLinkPreviewHref(
  targetPath: string | null | undefined,
  anchor: string | null | undefined,
  sourceUrl: string | null | undefined,
  collections: readonly BookMembershipLike[],
): string | null {
  const cleanAnchor = String(anchor || '').replace(/^#/, '').replace(/^\/+/, '').trim()
  const cleanTarget = String(targetPath || '').split('#', 1)[0].split('?', 1)[0].trim()
  if (!cleanAnchor) return /^\/docs\/[^/]+\/.+\.html$/i.test(cleanTarget) ? cleanTarget : null
  if (!cleanTarget) {
    if (!sourceUrl) return null
    try {
      const pathname = new URL(sourceUrl, 'http://tlda.invalid').pathname
      return /^\/docs\/[^/]+\/.+\.html$/i.test(pathname) ? `${pathname}#${cleanAnchor}` : null
    } catch {
      return null
    }
  }
  if (/^\/docs\/[^/]+\/.+\.html$/i.test(cleanTarget)) {
    return `${cleanTarget}#${cleanAnchor}`
  }
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(cleanTarget)) {
    return null
  }
  const memberPath = bookMemberLinkPath(cleanTarget, sourceUrl, collections)
  if (memberPath) {
    return `${memberPath}#${cleanAnchor}`
  }
  if (!sourceUrl) return null
  try {
    const pathname = new URL(cleanTarget, new URL(sourceUrl, 'http://tlda.invalid')).pathname
    return /^\/docs\/[^/]+\/.+\.html$/i.test(pathname) ? `${pathname}#${cleanAnchor}` : null
  } catch {
    return null
  }
}

export type PageBoundsLike = { x: number; y: number; w: number; h: number }

/**
 * Whether a docview sits in the reader's visible layout: within a page of the
 * document in every direction. A margin panel qualifies however the camera is
 * placed — scrolled just out of view is still the layout being worked in — and
 * a shape 24,000 units from the document does not (measured: clicks wrote there
 * and returned with no motion, no history, no error). Deliberately
 * camera-independent: membership must not flip as the reader scrolls.
 */
export function docviewInLayoutExtent(doc: PageBoundsLike, dv: PageBoundsLike): boolean {
  const ex = { x: doc.x - doc.w, y: doc.y - doc.h, w: doc.w * 3, h: doc.h * 3 }
  return dv.x < ex.x + ex.w && dv.x + dv.w > ex.x
    && dv.y < ex.y + ex.h && dv.y + dv.h > ex.y
}

export type LinkPeekState = {
  pageId: string
  /** Target shape plus anchor: `shape:book-page-1::fig-neighbors-letter`. */
  key: string
  touched: boolean
}

/**
 * The link-click contract: the first click peeks the target into the reader's
 * layout docview; a second click on the same link, with nothing done in the
 * docview in between, commits and navigates the main view. The tracker holds
 * the last peek; the caller reports docview interaction (pointer or wheel
 * inside the docview) via noteTouch.
 */
export function createLinkPeekTracker() {
  let last: LinkPeekState | null = null
  return {
    recordPeek(pageId: string, key: string) {
      last = { pageId, key, touched: false }
    },
    noteTouch() {
      if (last) last.touched = true
    },
    /** True when this click repeats the last peek on the same page untouched. */
    shouldCommit(pageId: string, key: string): boolean {
      return !!last && !last.touched && last.pageId === pageId && last.key === key
    },
    clear() {
      last = null
    },
  }
}

export type LinkPeekTracker = ReturnType<typeof createLinkPeekTracker>

/**
 * Exactly-once handling for a `tlda-navigate` post across mounts. The same
 * shape mounts several times — the main canvas plus each docview's nested
 * canvas render it (measured: four mounts of one chapter, two per canvas) —
 * and every mount's listener hears the same postMessage. Without this the
 * first mount peeks and the second reads the fresh peek as a repeat click
 * and commits, so every first click also goes. The guard clears on a
 * zero-delay timer: a microtask does NOT survive sibling dispatch (measured:
 * listener, microtask, listener — the checkpoint runs between listeners),
 * while a timer fires after the whole dispatch yet long before any real
 * second click can arrive.
 */
export function createNavigateDedupe() {
  let handling: string | null = null
  return {
    /** True when this post has not already been claimed by a sibling mount. */
    shouldHandle(msgKey: string): boolean {
      if (handling === msgKey) return false
      handling = msgKey
      setTimeout(() => {
        if (handling === msgKey) handling = null
      }, 0)
      return true
    },
  }
}

export type NavigateDedupe = ReturnType<typeof createNavigateDedupe>

/**
 * What a reader is told when a link's target is not there: the file and the
 * place it named, and why, so a broken link never reads like a working one.
 */
export function linkTargetNotFoundMessage(file: string | null, anchor: string | null, why?: string | null): string {
  const target = `${file || 'that link'}${anchor ? `#/${anchor}` : ''}`
  return `Link target not found: ${target}${why ? ` (${why.replace(/\.$/, '')})` : ''}.`
}

/**
 * Whether a link's place is missing from a target that resolved: a deck with
 * no such slide, or a page with no such section. A target that could not be
 * read at all is not this case; the opened page shows its own failure.
 */
export function linkPlaceMissing(anchor: string | null, resolved: { deck: boolean; at?: unknown; section?: boolean }): boolean {
  if (!anchor) return false
  return resolved.deck ? !resolved.at : resolved.section === false
}
