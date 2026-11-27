// Where pages come from.
//
// "Get me a page" is three questions — what documents are there, what is this
// one, and where do its bytes live — and until now the app answered all three by
// composing `/docs/…` URLs against the configured store. That works because a
// tlda server is serving the app as well as the pages. A published copy has no
// such server: the pages are files sitting beside the page that is asking for
// them, and the store it syncs marks to is somewhere else entirely.
//
// So the composition lives here rather than in the app, and the app stops
// knowing where pages come from. There are two implementations and the
// environment says which one this is, because nothing the browser can see
// distinguishes a copy on a file server from a page a tlda server handed it.
//
// NOT everything the app fetches from the store belongs here. Build errors,
// project metadata, health and fleet config are the development environment
// asking its own server about itself, and they stay where they were.
import { ACTIVE_CONFIG, PAGES_FROM, STORE_HTTP } from './activeConfig'
import { appendToken, getToken } from './authToken'
import { readClassroomToken } from './classroom/classroomToken'
import type { HtmlPageEntry } from './svgDocumentLoader'

export interface DocConfig {
  name: string
  pages: number
  basePath: string
  format?: 'svg' | 'png' | 'html' | 'slides' | 'markdown' | 'qmd' | 'pdf'
  // Set by the qmd builder only — see viewFormat() in shared/document-formats.mjs.
  renderedFormat?: 'html' | 'slides'
  sourceFormat?: string
  renderer?: string
  documentFormat?: string
  buildStatus?: string
  /** True only while the build is waiting for a slot and none of it has started; `buildStatus` stays `building`. */
  buildQueued?: boolean
  /** Whether the build wrote `toc.json`; absent on a server that does not say, which means ask. */
  tocAvailable?: boolean
  buildPhase?: string | null
  sourceRevision?: string | null
  acceptSeq?: number | null
  /** When the latest save (`sourceRevision`) was accepted; absent on a server that does not say. */
  acceptedAt?: string | null
  /** This project's build that is running now, with when its save was accepted; absent on a server that does not say. */
  runningBuild?: { sourceRevision: string | null; acceptSeq: number | null; acceptedAt: string | null } | null
  /** Every build of this project running now, oldest save first; absent on a server that does not say. */
  runningBuilds?: Array<{ sourceRevision: string | null; acceptSeq: number | null; acceptedAt: string | null }>
  /** The latest saves whose builds finished, newest first, each with its accept time and the recorded version showing it; absent on a server that does not say. */
  builtSaves?: Array<{ sourceRevision: string; acceptSeq: number | null; acceptedAt: string; shadowVersion: string }>
  starred?: boolean
  lastBuild?: string
  createdAt?: string
  targets?: { texBase: string; mainFile: string; pages: number }[]
  pageInfo?: HtmlPageEntry[]
}

// Doc assets come from the active config's STORE (http), injected by the server.
const ASSET_BASE = STORE_HTTP

// A published copy is flat: `book/chapter-x.html` sits beside the page asking
// for it, so there is no `/docs/<name>/` prefix to add — the document's bytes,
// and the `page-info.json` that lists them, sit under the served base. That
// base is `/` on a domain root (file server, user site) and the project path
// on a project-pages subpath; the destination's injected config names it.
export function filesBasePath(servedBase: string | undefined): string {
  if (!servedBase) return '/'
  return servedBase.endsWith('/') ? servedBase : `${servedBase}/`
}
// Join a base with a same-origin path without doubling: a path that already
// carries the base (documentBase output) passes through untouched.
export function joinServedBase(servedBase: string | undefined, path: string): string {
  const base = filesBasePath(servedBase)
  if (path.startsWith(base)) return path
  return `${base}${path.startsWith('/') ? path.slice(1) : path}`
}
export const FILES_BASE = filesBasePath(ACTIVE_CONFIG.basePath)

/** Only an explicitly named private document uses the backend in a file shell. */
function selectedPrivateDocument(name: string): boolean {
  const params = new URLSearchParams(window.location.search)
  return window.location.pathname.endsWith('/app.html')
    && !!params.get('location') && params.get('privateProject') === name
}

/**
 * Where one document's bytes live.
 *
 * Derived from the name every time rather than read from whatever a payload
 * carried, which is the rule both callers below already followed separately.
 */
export function documentBase(name: string): string {
  return PAGES_FROM === 'files' && !selectedPrivateDocument(name) ? FILES_BASE : `${ASSET_BASE}/docs/${encodeURIComponent(name)}/`
}

// Fetch a single document config from the API — fast path for ?project=X
//
// Both credentials ride the same way the sync socket carries them: the bearer
// via the patched fetch's Authorization header, the classroom token via
// `appendToken` on the URL. A bare fetch reaches a classroom-restricted
// project as nobody and is refused — and the refusal used to prescribe
// `?token=`, which cannot help when the bearer admits but no classroom
// principal resolves. The message names what is actually missing instead.
export async function fetchDocConfig(projectName: string, includePageInfo = false): Promise<DocConfig | null> {
  // No API to ask: a file server answers for files. The manifest the publish
  // step wrote already carries every document on this copy, so the entry IS the
  // config — and `page-info.json` is fetched from the base path by whichever
  // loader needs it, exactly as it is in the store case.
  if (PAGES_FROM === 'files' && !selectedPrivateDocument(projectName)) {
    const documents = await fetchManifest()
    return documents[projectName] || null
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    const url = appendToken(`${ASSET_BASE}/api/projects/${projectName}${includePageInfo ? '?include=page-info' : ''}`)
    const resp = await fetch(url, { signal: controller.signal })
    if (resp.status === 401 || resp.status === 403) {
      if (PAGES_FROM === 'files' && selectedPrivateDocument(projectName)) {
        const detail = await resp.json().catch(() => null)
        throw new Error(detail?.error || `Your classroom sign-in cannot read this private document (HTTP ${resp.status}).`)
      }
      if (!getToken()) {
        throw new Error('Authentication required. Add ?token=TOKEN to the URL.')
      }
      if (!readClassroomToken()) {
        throw new Error('This project needs your classroom sign-in for this course — open your Continue link or registration page, then reload.')
      }
      const detail = await resp.json().catch(() => null)
      throw new Error(detail?.error || 'This project is not shared with that classroom sign-in.')
    }
    if (resp.status === 404) return null
    if (!resp.ok) return null
    const data = await resp.json()
    data.basePath = documentBase(projectName)
    return data as DocConfig
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error('Server not responding. Try reloading.')
    }
    throw e
  } finally {
    clearTimeout(timeout)
  }
}

// A book collection, derived live by the server from an owner's accepted
// manifest. `members` is in manifest order; `state` says whether the computed
// name resolves to a project bound to that root. Unresolved members are part
// of the collection — the container shows them, it never drops them.
export interface BookCollectionMember {
  item: string
  name: string
  title: string
  level: 'part' | 'chapter'
  state: 'linked' | 'no-project' | 'root-mismatch' | 'unbound'
  completed?: boolean
}

export interface BookCollection {
  owner: string
  manifestRev: string
  title: string | null
  members: BookCollectionMember[]
  // True for the collection the deployment names as its primary book (`primaryBook`). Optional so a
  // collection served from before the marking reads as non-primary.
  primary?: boolean
  // The decks the book's slides profile lists, each resolved to its own project. Not shown as
  // members; used to route a link from one deck to another. Optional for an older server.
  decks?: { item: string; name: string; state: string }[]
}

export interface BookCollectionError {
  owner: string
  revision: string | null
  cause: string
}

// Fetch book collections at runtime. A published copy has no server to derive
// them, so files mode returns empty — the only silent empty this function
// produces. In store mode every failure (HTTP, network, malformed payload)
// throws: an index that cannot read its books says so visibly instead of
// rendering a bookless index that looks complete.
export async function fetchBookCollections(): Promise<{ collections: BookCollection[]; errors: BookCollectionError[] }> {
  if (PAGES_FROM === 'files') return { collections: [], errors: [] }
  const resp = await fetch(`${ASSET_BASE}/api/projects/book-collections`)
  if (resp.status === 401 || resp.status === 403) {
    throw new Error('Authentication required. Add ?token=TOKEN to the URL.')
  }
  if (!resp.ok) {
    throw new Error(`Book collections unavailable: HTTP ${resp.status}`)
  }
  const data = await resp.json()
  if (!data || typeof data !== 'object' || !Array.isArray(data.collections) || !Array.isArray(data.errors)) {
    throw new Error('Book collections unavailable: malformed response')
  }
  return { collections: data.collections, errors: data.errors }
}

// Fetch document manifest at runtime — derives basePath from key
export async function fetchManifest(bustCache = false): Promise<Record<string, DocConfig>> {
  try {
    const base = PAGES_FROM === 'files' ? `${FILES_BASE}manifest.json` : `${ASSET_BASE}/docs/manifest.json`
    const url = base + (bustCache ? `?t=${Date.now()}` : '')
    const resp = await fetch(url)
    if (resp.status === 401 || resp.status === 403) {
      throw new Error('Authentication required. Add ?token=TOKEN to the URL.')
    }
    if (!resp.ok) return {}
    const data = await resp.json()
    const docs = data.documents || {}
    // Derive basePath from key — never trust a stored value
    for (const [key, config] of Object.entries(docs) as [string, DocConfig][]) {
      config.basePath = documentBase(key)
    }
    return docs
  } catch (e) {
    if (e instanceof Error && e.message.includes('Authentication')) throw e
    return {}
  }
}
