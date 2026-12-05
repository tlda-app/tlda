// Reading deck sources for the outline view: the live deck, one of its
// versions, or another deck, as the outline's `from=` / `rev=` lines name them.
import { STORE_HTTP } from './activeConfig'
import { appendToken } from './authToken'
import { firstDeclaredRootPath } from './projectRoots'

const apiPath = (project: string, path: string) =>
  `${STORE_HTTP.replace(/\/$/, '')}/api/projects/${encodeURIComponent(project)}${path}`

export interface DeckSourceSnapshot {
  source: string
  /** The accepted source revision (40-hex) for a live or revision read; the build hash for a recorded build. */
  revision: string
}

/**
 * Read a deck's source: live when `revision` is empty, at a recorded build
 * when it is `build-<hash>`, otherwise at that source revision.
 */
export async function fetchDeckSource(
  project: string,
  file: string,
  revision?: string | null,
  signal?: AbortSignal,
): Promise<DeckSourceSnapshot> {
  if (revision && revision.startsWith('build-')) {
    const hash = revision.slice('build-'.length)
    const res = await fetch(
      appendToken(apiPath(project, `/history/shadow/source?version=${encodeURIComponent(hash)}&file=${encodeURIComponent(file)}`)),
      { signal },
    )
    if (!res.ok) throw new Error(`${project} ${file} at build ${hash.slice(0, 7)}: HTTP ${res.status}`)
    const data = await res.json()
    return { source: String(data?.content ?? ''), revision: String(data?.version || hash) }
  }
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : ''
  const res = await fetch(appendToken(apiPath(project, `/source/${encodeURIComponent(file)}${query}`)), { signal })
  if (!res.ok) throw new Error(`${project} ${file}${revision ? ` at ${revision.slice(0, 7)}` : ''}: HTTP ${res.status}`)
  const header = res.headers.get('X-TLDA-Source-Revision') || revision || ''
  return { source: await res.text(), revision: header }
}

export interface DeckProjectSummary {
  name: string
  title: string
  /** The deck's own root: its first declared .qmd. */
  deckFile: string
}

/** The projects whose main document is a Quarto deck. */
export async function listDeckProjects(signal?: AbortSignal): Promise<DeckProjectSummary[]> {
  const res = await fetch(appendToken(`${STORE_HTTP.replace(/\/$/, '')}/api/projects?include=documents`), { signal })
  if (!res.ok) throw new Error(`Projects: HTTP ${res.status}`)
  const data = await res.json()
  const projects: Array<Record<string, unknown>> = Array.isArray(data?.projects) ? data.projects : []
  return projects
    .map(p => ({ p, deck: firstDeclaredRootPath(p, path => /\.qmd$/i.test(path)) }))
    .filter(({ p, deck }) => {
      if (!deck || p.archived === true) return false
      // A deck root is one whose last build made slides; a root under `decks/` is
      // one before it has built.
      const documents = Array.isArray(p.documents) ? p.documents as Array<{ root?: unknown, document?: unknown }> : []
      return documents.some(d => d.root === deck && d.document === 'slides') || /(^|\/)decks\//.test(deck)
    })
    .map(({ p, deck }) => ({ name: String(p.name), title: String(p.title || p.name), deckFile: deck as string }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

async function fetchProjectDeckFile(project: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(appendToken(apiPath(project, '')), { signal })
  if (!res.ok) throw new Error(`${project}: HTTP ${res.status}`)
  const data = await res.json()
  const deck = firstDeclaredRootPath(data, path => /\.qmd$/i.test(path)) || firstDeclaredRootPath(data)
  if (!deck) throw new Error(`${project} declares no document root (documentRoots ${JSON.stringify(data?.documentRoots ?? null)})`)
  return deck
}

/** Where an outline provenance key (`proj@rev`, `proj`, `@rev`) points. */
export function parseOutlineSourceKey(key: string, here: { project: string }) {
  const at = key.indexOf('@')
  const project = at === 0 ? here.project : at > 0 ? key.slice(0, at) : key
  const revision = at >= 0 ? key.slice(at + 1) : null
  return { project, revision }
}

/** Fetch the source an outline provenance key names. */
export async function fetchOutlineSourceKey(
  key: string,
  here: { project: string; sourceFile: string },
  signal?: AbortSignal,
): Promise<string> {
  const { project, revision } = parseOutlineSourceKey(key, here)
  const file = project === here.project ? here.sourceFile : await fetchProjectDeckFile(project, signal)
  return (await fetchDeckSource(project, file, revision, signal)).source
}

export function deckSourceCommitUrl(project: string) {
  return apiPath(project, '/source-room/files')
}

/** The rendered page a deck source builds to, for previews. */
export function deckPagePath(sourceFile: string) {
  return sourceFile.replace(/\.(?:qmd|Rmd|md|ipynb)$/i, '.html')
}

/** A preview link to one slide of a deck: live, or as of a recorded build. */
export function deckSlideHref(project: string, sourceFile: string, slideId: string, revision?: string | null) {
  const page = deckPagePath(sourceFile).split('/').map(encodeURIComponent).join('/')
  if (revision && revision.startsWith('build-')) {
    const hash7 = revision.slice('build-'.length).slice(0, 7)
    return `/docs/${encodeURIComponent(project)}/history/shadow-${encodeURIComponent(hash7)}/quarto/${page}#${slideId}`
  }
  return `/docs/${encodeURIComponent(project)}/${page}#${slideId}`
}
