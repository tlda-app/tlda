/**
 * Book collections, derived live from accepted manifests.
 *
 * A collection is a project whose ACCEPTED revision carries a Quarto config
 * declaring book items, paired with those items in manifest order. Normal
 * book linking creates item projects, so their accepted manifests also
 * establish the collection. Repeated carriers coalesce below. Each read checks
 * current derivation inputs before reusing a short-lived result; changed inputs
 * re-read accepted manifests and compute the member list. A manifest edit takes
 * effect on the next read.
 *
 * Establishment is the live manifest yielding items — not a project shape, a
 * stored member list, or the creation-era `sourceOwner` field (withdrawn as
 * membership in 8982946: the sets differ in both directions). Names are
 * computed from manifest paths by `bookItemProjectName`, the same rule the
 * `book link` creator used — a candidate, never proof of binding. Binding is
 * validated per member against the current project record.
 *
 * The manifest item's own project is authoritative. Another project's root
 * path, build date, or live binding cannot transfer that membership. Missing
 * records and unreadable unbound items remain visible as unlinked items in
 * manifest order. A closed editing checkout keeps its own retained page.
 * Explicitly completed primary-book members keep that page while archived;
 * ordinary archives and other collections retain their existing visibility.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { listProjects, outputDir, liveProjectDir, readProject, readQuartoConfigAtRevision, sourceLifecycleStore, getProjectsDir } from './project-store.mjs'
import { coalesceInflight } from '../../shared/inflight-coalesce.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { CONFIG_DIR, loadServerConfig } from '../../shared/config.mjs'
import { bookItemProjectName, bookItemTitle, bookRootsFrom, bookRootLevelsFrom } from '../../shared/quarto-project-config.mjs'
import { deckRenderEntriesFrom } from '../../shared/qmd-deck-roots.mjs'
import { readDocumentManifest } from './document-manifest.mjs'
import { resolveContainedPath } from './path-containment.mjs'

// Git spawns are ~8.5ms per file and one owner costs one batched spawn; the
// scan still fans out over every project with an accepted revision, so it runs
// bounded rather than all at once.
const SCAN_PARALLELISM = 8

/**
 * The container's display title: the accepted manifest's declared book title,
 * trimmed, or null when no nonempty title is declared. Display content only —
 * never part of the group identity, and never a reason to drop the
 * collection: a missing title is a visible condition, not a refusal.
 */
export function bookTitleFrom(parsed) {
  const raw = parsed?.book?.title
  if (typeof raw !== 'string') return null
  const title = raw.trim()
  return title || null
}

function rootBound(record, item) {
  if (record?.mainFile === item) return true
  const roots = Array.isArray(record?.documentRoots) ? record.documentRoots : []
  return roots.some(entry => (typeof entry === 'string' ? entry : entry?.path) === item)
}

/**
 * Projects with a daemon-reported checkout binding, or null when the registry
 * says nothing. Null means unknown, not unbound: a missing file, an
 * unparseable one, or zero reported bindings all read as "no daemon has told
 * us anything", and the member ladder below answers the legacy way. Only a
 * registry with at least one binding activates binding-aware resolution.
 */
export function boundProjectSet() {
  try {
    const path = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH || join(CONFIG_DIR, 'server-source-bindings.json')
    if (!existsSync(path)) return null
    const bindings = JSON.parse(readFileSync(path, 'utf8'))?.bindings
    if (!bindings || typeof bindings !== 'object') return null
    const names = new Set(
      Object.values(bindings).map(row => row?.project).filter(name => typeof name === 'string'),
    )
    return names.size > 0 ? names : null
  } catch {
    return null
  }
}

// Closing a local editing checkout does not close its published page. Read
// only this item's own output, with the root and page declared by its builder.
export function hasRetainedBookPage(name, item) {
  try {
    const out = outputDir(name)
    const manifest = readDocumentManifest(out)
    return !!manifest?.pages.some(page =>
      (page.source?.file || manifest.source?.root) === item
      && statSync(resolveContainedPath(out, page.file)).isFile())
  } catch {
    // Unreadable output cannot establish readability; retain the unbound row.
    return false
  }
}

/** Resolve the manifest item's own project, without substituting another carrier. */
export function resolveBookMember(item, { records, boundProjects, owner = null, primary = null }) {
  const name = bookItemProjectName(item)
  const record = records.get(name) || null
  const completed = !!(record?.archived && primary && owner === primary
    && record.completedBook?.book === primary && hasRetainedBookPage(name, item))
  if (!record || (record.archived && !completed)) return { name, record, state: 'no-project' }
  if (!rootBound(record, item)) return { name, record, state: 'root-mismatch' }
  if (boundProjects && !boundProjects.has(name) && !hasRetainedBookPage(name, item)) {
    return { name, record, state: 'unbound' }
  }
  return { name, record, state: 'linked', ...(completed ? { completed: true } : {}) }
}

/**
 * The title the reader already sees on the member's own page: its served
 * `toc.json` head row. Record titles are filename stems from link time
 * ("Chapter Random Variables And Moments"); the page says "Means and Markov's
 * Inequality". Null when the member never built or its toc is unreadable, and
 * the caller falls back down the ladder.
 */
export function servedMemberTitle(name) {
  try {
    const toc = JSON.parse(readFileSync(join(outputDir(name), 'toc.json'), 'utf8'))
    const head = Array.isArray(toc) ? toc[0] : null
    const title = typeof head?.title === 'string' ? head.title.trim() : ''
    return title ? withoutRenderedChapterNumber(name, title) : null
  } catch {
    return null
  }
}

/**
 * The member's title without the chapter number its own render put in front.
 *
 * Each item renders alone, in its own checkout, and Quarto numbers it from
 * that checkout's chapter list as it stood when the item last built. Items
 * built on different days therefore carry numbers from different books ("11"
 * three times in qtm285-book, measured 2026-11-11). The book's own order is
 * the number; the index shows the item in that order.
 *
 * Only the text Quarto marked as the number comes off: the rendered heading's
 * `<span class="chapter-number">`. A title an author wrote with a number in it
 * ("1.1 Calibration") has no such span and is left alone.
 */
function withoutRenderedChapterNumber(name, title) {
  try {
    const pages = JSON.parse(readFileSync(join(outputDir(name), 'page-info.json'), 'utf8'))
    const file = Array.isArray(pages) ? pages[0]?.file : null
    if (typeof file !== 'string' || !file) return title
    const html = readFileSync(join(outputDir(name), file), 'utf8')
    const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] || ''
    const number = /<span class="chapter-number">([^<]*)<\/span>/i.exec(heading)?.[1]?.trim()
    if (!number || !title.startsWith(number)) return title
    const rest = title.slice(number.length)
    return /^\s/.test(rest) && rest.trim() ? rest.trim() : title
  } catch {
    return title
  }
}

/**
 * The primary book's member list from its bound index project, or null.
 *
 * The book's root page `index.qmd` is its own project, and the bound project's
 * branch is where the book's chapter list is edited; the primary book's own
 * accepted manifest can trail it. When that project is bound and its accepted
 * revision declares book items, those items and levels are the primary's.
 */
async function boundIndexManifest(owner, items, records, boundProjects) {
  const index = items.find(item => item === 'index.qmd')
  const name = index && bookItemProjectName(index)
  if (!name || name === owner || !records.get(name) || !boundProjects?.has(name)) return null
  try {
    const revision = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))?.sourceRevision
    const config = revision && await readQuartoConfigAtRevision(name, revision)
    const live = config ? bookRootsFrom(config.parsed) : []
    return live.length ? { items: live, levels: bookRootLevelsFrom(config.parsed) } : null
  } catch {
    return null
  }
}

function rootsOf(record) {
  const declared = (record?.documentRoots || []).map(root => root?.path).filter(Boolean)
  const roots = declared.length ? declared : [record?.mainFile].filter(Boolean)
  return roots.map(root => String(root).replace(/^\.\//, ''))
}

async function deriveOne(name, records, boundProjects, primary = configuredPrimaryBook()) {
  let status
  try {
    status = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))
  } catch (error) {
    return { error: { owner: name, revision: null, cause: error?.message || String(error) } }
  }
  const revision = status?.sourceRevision || null
  // No accepted revision: nothing to read the manifest from. A valid no-book
  // answer, not a failure — most projects never carry a manifest.
  if (!revision) return null
  let config
  try {
    config = await readQuartoConfigAtRevision(name, revision)
  } catch (error) {
    return { error: { owner: name, revision, cause: error?.message || String(error) } }
  }
  let items = config ? bookRootsFrom(config.parsed) : []
  if (items.length === 0) {
    const primaryError = primaryManifestError({ owner: name, revision, config, primary })
    if (primaryError) return { error: primaryError }
    return null
  }
  // Inheriting the course config does not make an item project a book. Its
  // document roots must include the book's index. Testing for later members
  // misses new decks that the inherited chapter list does not name yet.
  const roots = rootsOf(records.get(name))
  if (name !== primary && !roots.includes('index.qmd') && !roots.includes(items[0])) return null
  let levels = config ? bookRootLevelsFrom(config.parsed) : new Map()
  if (name === primary) {
    const live = await boundIndexManifest(name, items, records, boundProjects)
    if (live) ({ items, levels } = live)
  }
  const members = []
  for (const item of items) {
    const resolved = resolveBookMember(item, { owner: name, primary, records, boundProjects })
    members.push({
      item,
      name: resolved.name,
      // A linked member shows the title its own page shows; anything else
      // shows the record or the stem, since no built page of THIS item exists
      // to read one from.
      title: resolved.record?.titleEdited ? resolved.record.title : resolved.state === 'linked'
        ? (servedMemberTitle(resolved.name) || resolved.record?.title || bookItemTitle(item))
        : (resolved.record?.title || bookItemTitle(item)),
      level: levels.get(item) || 'chapter',
      state: resolved.state,
      ...(resolved.completed ? { completed: true } : {}),
    })
  }
  // The decks the book's slides profile lists, each resolved to its own
  // project the way a chapter is. Kept apart from `members`, which the book's
  // tabs show: these are for routing a link between two decks to the deck's
  // project (bookMemberLinkPath).
  const stems = items.map(item => item.split('/').pop().replace(/\.qmd$/i, ''))
  const decks = deckRenderEntriesFrom(config.slidesProfile, stems).map(item => {
    const resolved = resolveBookMember(item, { owner: name, primary, records, boundProjects })
    return { item, name: resolved.name, state: resolved.state }
  })
  const owner = records.get(name)
  const collection = { owner: name, manifestRev: revision, manifestConfigRevision: config.configRevision, title: owner?.titleEdited ? owner.title : bookTitleFrom(config?.parsed), members, decks }
  return { collection }
}

/**
 * Group key for coalescing repeated carrier configs: the carrier's DECLARED
 * ordered items, the resolved chapter-project names, and the declared levels.
 * Same ordered manifest plus same resolved chapters coalesce; the key never
 * sees manifest bytes, so irrelevant config-byte differences (comments,
 * whitespace, a revision skew like cal-binary's +14B) do not split a group.
 * Different declared orders, item sets, or level markup remain DISTINCT
 * groups — no silent winner, no union; the split stays visible as separate
 * containers. Levels join the key because they are carrier-parsed: a level
 * skew splits rather than silently taking one carrier's levels.
 */
function groupKey(collection) {
  return [
    collection.members.map(member => member.item).join('\0'),
    collection.members.map(member => member.name).join('\0'),
    collection.members.map(member => member.level || 'chapter').join('\0'),
  ].join('\0\0')
}

export function coalesceRepeatedCarriers(survivors, primary = configuredPrimaryBook()) {
  const groups = new Map()
  for (const collection of survivors) {
    const key = groupKey(collection)
    const group = groups.get(key)
    if (group) group.push(collection)
    else groups.set(key, [collection])
  }
  return [...groups.values()].map(group => {
    // Deterministic survivor among content-identical carriers: members and
    // levels are equal by key, so only the owner/manifestRev label comes
    // from the surviving carrier. Preserve the identified book owner when
    // present; otherwise the first linked manifest item anchors a normally
    // linked book. A historical/test carrier cannot outrank that item.
    const memberIndex = collection => {
      const index = collection.members.findIndex(member => member.name === collection.owner && member.state === 'linked')
      return index < 0 ? Infinity : index
    }
    group.sort((a, b) => Number(b.owner === primary) - Number(a.owner === primary)
      || memberIndex(a) - memberIndex(b) || a.owner.localeCompare(b.owner))
    return group[0]
  })
}

/**
 * The project the deployment names as its primary book, or null when none is.
 *
 * Deployment-owned configuration (`primaryBook` in the server config), never a
 * name in this source: a server carries many book manifests (the live book,
 * stale carriers, test copies), and neither a title match nor a build date can say
 * which one is the live one, so the deployment says. Nothing configured means no
 * primary: the collections are still derived, none is pinned first or opened by
 * default, and the result says so. It is not guessed from a name or a date.
 */
export function configuredPrimaryBook() {
  try {
    const value = loadServerConfig().primaryBook
    return typeof value === 'string' && value.trim() ? value.trim() : null
  } catch {
    return null
  }
}

/**
 * The primary failing loud. Every other owner without a readable manifest is
 * correctly silent — most projects never carry one. But the pinned book
 * resolving to nothing is never nothing: it is the index fold and every
 * member TOC flipping at once (measured: a manifest-less accept at 02:34
 * took the collection with no error and cost the chase). So a primary owner
 * with an accepted revision and no readable manifest returns an error entry
 * for the existing visible owner-row path instead of null. Not a retry and
 * not a guess at an older manifest: it says what is wrong, where he looks.
 */
export function primaryManifestError({ owner, revision, config, primary = configuredPrimaryBook() }) {
  if (!primary || owner !== primary) return null
  if (!revision) return null
  if (config) return null
  return {
    owner,
    revision,
    cause: `Book manifest missing from accepted revision ${String(revision).slice(0, 8)} — that tree carries no _quarto.yml with a book declaration`,
  }
}

/**
 * The neighbours of one member project in its book, or null when the project
 * is no served collection's linked member.
 *
 * The member half of the index's open-book path, server-side: same collection
 * fetch, same member resolution as the client's `useMemberBook` — a member of
 * several collections reads the primary one, else the first by owner name —
 * so serve-time neighbours agree with the viewer. Adjacency is over LINKED
 * members in manifest order; unlinked rows have no page to navigate to.
 * Neighbours are names; titles stay with the caller, which reads them from
 * member output exactly as before.
 */
export function bookNeighboursForMember(name, collections) {
  const mine = (collections || [])
    .filter(collection => (collection.members || []).some(member => member.state === 'linked' && member.name === name))
    .sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false) || String(a.owner).localeCompare(String(b.owner)))
  if (mine.length === 0) return null
  const linked = mine[0].members.filter(member => member.state === 'linked')
  const idx = linked.findIndex(member => member.name === name)
  if (idx === -1) return null
  return { prev: linked[idx - 1]?.name || null, next: linked[idx + 1]?.name || null }
}

/**
 * Whether `name` can be any collection's linked member, from its own record.
 *
 * A linked member is the project `bookItemProjectName(item)` names, and only
 * when `item` is one of its own roots (`resolveBookMember` → `rootBound`). So
 * a project none of whose roots carries its name is a linked member of no
 * collection, whatever the manifests say, and `bookNeighboursForMember` is
 * null for it. Answering that from the record skips a scan of every
 * project's accepted manifest (seconds on a server with a few hundred
 * projects) for a result already known.
 */
export function mayBeLinkedBookMember(name, record) {
  const roots = Array.isArray(record?.documentRoots) ? record.documentRoots : []
  return [record?.mainFile, ...roots.map(entry => (typeof entry === 'string' ? entry : entry?.path))]
    .some(root => typeof root === 'string' && root && bookItemProjectName(root) === name)
}

/**
 * Every book collection on this server, derived live.
 *
 * Returns `{ collections, errors }`. `errors` carries one entry per owner
 * whose manifest could not be read or parsed — `{ owner, revision, cause }` —
 * for the existing visible error path. Valid no-book declarations appear in
 * neither array. Each collection carries `primary`, true for the collection
 * the deployment names (`configuredPrimaryBook`) — the index pins it first and
 * opens it. `primaryOwner` says which, or null with a `primaryNote` saying why
 * none is pinned. `options.primary` overrides the configured name (tests).
 */
// Reuse only while the derivation's inputs match. Accepted revisions are
// immutable; the existing lifecycle index avoids reopening every source store
// merely to discover that none changed. Titles are publication files, so their
// replacement/edit metadata participates too. The short maximum age also bounds
// recovery from transient read failures or out-of-process repairs.
const COLLECTION_MAX_AGE_MS = 30_000
const collectionInflight = new Map()
let collectionCache = null

async function collectionInputs(primary) {
  const records = new Map((await listProjects()).map(project => [project.name, project]))
  const boundProjects = boundProjectSet()
  const ordered = [...records].sort(([a], [b]) => a.localeCompare(b))
  const key = JSON.stringify([
    getProjectsDir(), primary, ordered,
    // A project's accepted revision moves only by a write to its journal.
    ordered.map(([name]) => {
      try {
        const s = statSync(join(liveProjectDir(name), '.source-lifecycle', 'operations.json'))
        return [name, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]
      } catch { return [name, null] }
    }),
    boundProjects ? [...boundProjects].sort() : null,
    ordered.map(([name]) => {
      try {
        const s = statSync(join(outputDir(name), 'toc.json'))
        return [name, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]
      } catch { return [name, null] }
    }),
  ])
  return { key, records, boundProjects }
}

export async function deriveBookCollections({ primary } = {}) {
  const primaryOwner = primary === undefined ? configuredPrimaryBook() : primary
  const inputs = await collectionInputs(primaryOwner)
  if (collectionCache?.key === inputs.key && Date.now() - collectionCache.at < COLLECTION_MAX_AGE_MS) {
    return structuredClone(collectionCache.value)
  }
  const value = await coalesceInflight(collectionInflight, inputs.key, async () => {
    const result = await scanBookCollections(inputs.records, inputs.boundProjects, primaryOwner)
    // A change during the scan must not leave a reusable mixed-generation result.
    if ((await collectionInputs(primaryOwner)).key === inputs.key) {
      collectionCache = { key: inputs.key, at: Date.now(), value: result }
    }
    return result
  })
  return structuredClone(value)
}

async function scanBookCollections(records, boundProjects, primaryOwner) {
  const names = [...records.keys()].filter(name => !records.get(name)?.archived)
  const survivors = []
  const errors = []
  for (let i = 0; i < names.length; i += SCAN_PARALLELISM) {
    const batch = await Promise.all(names.slice(i, i + SCAN_PARALLELISM).map(name => deriveOne(name, records, boundProjects, primaryOwner)))
    for (const row of batch) {
      if (!row) continue
      if (row.collection) survivors.push(row.collection)
      if (row.error) errors.push(row.error)
    }
  }
  const collections = coalesceRepeatedCarriers(survivors, primaryOwner)
    .map(collection => ({ ...collection, primary: Boolean(primaryOwner) && collection.owner === primaryOwner }))
  collections.sort((a, b) => a.owner.localeCompare(b.owner))
  errors.sort((a, b) => a.owner.localeCompare(b.owner))
  return {
    collections, errors, primaryOwner: primaryOwner || null,
    ...(primaryOwner ? {} : { primaryNote: 'No primary book is configured, so none is pinned first or opened by default. Set primaryBook in the server config to name one.' }),
  }
}
