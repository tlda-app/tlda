/**
 * Book collections, derived live from accepted manifests.
 *
 * A collection is a project whose ACCEPTED revision carries a Quarto config
 * declaring book items — unless the project is itself one of those items,
 * in which case it is a member, not another container for the same
 * manifest — paired with those items in manifest order. Nothing is stored:
 * every read resolves the owner's accepted revision, reads its manifest
 * bytes, and computes the member list. A manifest edit takes effect on the
 * next read.
 *
 * Establishment is the live manifest yielding items — not a project shape, a
 * stored member list, or the creation-era `sourceOwner` field (withdrawn as
 * membership in 8982946: the sets differ in both directions). Names are
 * computed from manifest paths by `bookItemProjectName`, the same rule the
 * `book link` creator used — a candidate, never proof of binding. Binding is
 * validated per member against the current project record.
 *
 * Member resolution prefers a LIVE project: among the records root-bound to
 * the item, one with a daemon-reported checkout binding wins, freshest build
 * first. The candidate-name record is what `book link` created, and it is
 * often a corpse — never built, no checkout — while the chapter Skip actually
 * works in lives under another name (measured: `chapter-sampling` unbuilt
 * against `control-sampling` built). Resolving by name alone shows him the
 * corpse. The binding registry is the daemon's own report
 * (`server-source-bindings.json`, written by the `source-bindings-set`
 * handler); this module only reads it. A missing or empty registry means no
 * daemon has ever reported — a daemonless preview, a fresh server — and
 * resolution falls back to the legacy candidate-name ladder exactly, so those
 * servers see no change.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listProjects, outputDir, readProject, readQuartoConfigAtRevision, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { CONFIG_DIR } from '../../shared/config.mjs'
import { bookItemProjectName, bookItemTitle, bookRootsFrom, bookRootLevelsFrom } from '../../shared/quarto-project-config.mjs'
import { annotateReleased, parseScheduleData, releasedSources, scheduleToday, scheduleYear } from './book-release.mjs'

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

function freshnessMs(record) {
  const ms = Date.parse(record?.lastBuildSuccess || record?.lastBuild || record?.createdAt || '')
  return Number.isFinite(ms) ? ms : 0
}

/**
 * One manifest item's project, or the honest reason there is none.
 *
 * With a live registry (`boundProjects` non-null): every non-archived record
 * root-bound to the item and carrying a reported binding is a candidate, the
 * freshest build wins, ties break by name. The owner itself is never its own
 * member. Nothing bound resolves by the candidate name instead: no record is
 * `no-project`, a record bound elsewhere is `root-mismatch`, and a record
 * bound HERE but with no live checkout is `unbound` — the corpse case, shown
 * rather than linked.
 *
 * Without one (`boundProjects` null): the legacy ladder exactly —
 * candidate-name record or `no-project`, `rootBound` or `root-mismatch`.
 * Daemonless servers keep the answers they already serve.
 *
 * Returns `{ name, record, state }`. `name` is the resolved project for
 * `linked`, else the candidate name the row is identified by.
 */
export function resolveBookMember(item, { owner, records, boundProjects }) {
  const candidateName = bookItemProjectName(item)
  if (boundProjects) {
    const bound = [...records.values()]
      .filter(record => record?.name !== owner && !record?.archived && boundProjects.has(record?.name) && rootBound(record, item))
      .sort((a, b) => (freshnessMs(b) - freshnessMs(a)) || String(a.name).localeCompare(String(b.name)))
    if (bound.length > 0) return { name: bound[0].name, record: bound[0], state: 'linked' }
    const record = records.get(candidateName) || null
    if (!record) return { name: candidateName, record: null, state: 'no-project' }
    if (!rootBound(record, item)) return { name: candidateName, record, state: 'root-mismatch' }
    return { name: candidateName, record, state: 'unbound' }
  }
  const record = records.get(candidateName) || null
  return {
    name: candidateName,
    record,
    state: !record ? 'no-project' : rootBound(record, item) ? 'linked' : 'root-mismatch',
  }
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
    return title || null
  } catch {
    return null
  }
}

async function deriveOne(name, records, boundProjects) {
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
  const items = config ? bookRootsFrom(config.parsed) : []
  if (items.length === 0) {
    const primaryError = primaryManifestError({ owner: name, revision, config })
    if (primaryError) return { error: primaryError }
    return null
  }
  // A project that is itself an item of the manifest it carries is a member,
  // not another container for that same manifest — measured on ordinary
  // items deriving byte-identical repeats of the owner's book. The naming
  // relation already exists for members, so this adds no counts, no
  // hardcodes, and no registry.
  const selfNamed = items.some(item => bookItemProjectName(item) === name)
  if (selfNamed) return null
  const levels = config ? bookRootLevelsFrom(config.parsed) : new Map()
  const members = []
  for (const item of items) {
    const resolved = resolveBookMember(item, { owner: name, records, boundProjects })
    members.push({
      item,
      name: resolved.name,
      // A linked member shows the title its own page shows; anything else
      // shows the record or the stem, since no built page of THIS item exists
      // to read one from.
      title: resolved.state === 'linked'
        ? (servedMemberTitle(resolved.name) || resolved.record?.title || bookItemTitle(item))
        : (resolved.record?.title || bookItemTitle(item)),
      level: levels.get(item) || 'chapter',
      state: resolved.state,
    })
  }
  // Release flags from the course schedule, read at the same revision as
  // the manifest so the two cannot skew. Absence is a valid no-schedule
  // answer — not every book has one — and keeps everything, silently. A
  // present schedule that cannot be read or parsed is a visible error, and
  // the collection still stands, fail-open: a filter that cannot read its
  // rule must never hide his taught chapters.
  let scheduleError = null
  let released = null
  try {
    const blobs = await (await sourceLifecycleStore(name)).readRevisionFiles(revision, ['bin/generate-index.py', 'index.qmd'])
    const pyText = blobs.get('bin/generate-index.py')?.toString('utf8') || null
    const indexText = blobs.get('index.qmd')?.toString('utf8') || null
    if (pyText && indexText) {
      const { dates, entries } = parseScheduleData(pyText)
      released = releasedSources({ dates, entries, year: scheduleYear(indexText), today: scheduleToday() })
    }
  } catch (error) {
    scheduleError = { owner: name, revision, cause: `schedule unreadable: ${error?.message || error}` }
  }
  const flags = released ? annotateReleased(items, levels, released) : null
  for (const member of members) member.released = flags ? flags.get(member.item) !== false : true
  const collection = { owner: name, manifestRev: revision, title: bookTitleFrom(config?.parsed), members }
  if (scheduleError) return { collection, error: scheduleError }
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

function coalesceRepeatedCarriers(survivors) {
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
    // from the surviving carrier.
    group.sort((a, b) => a.owner.localeCompare(b.owner))
    return group[0]
  })
}

/**
 * The book's owner: the project whose accepted manifest IS the canonical book
 * manifest. Derived from the book model (#8935330 §2/§19: the manifest
 * identifies the book), not configured — a server carries many book
 * manifests (live book, stale scratch carriers, test copies; §13 plus §14's
 * no-cleanup rule predicts exactly these corpses), and neither a title match
 * nor a build date can tell the live one, so the identification is done once
 * against the canonical checkout and recorded here:
 *
 * - checkout `~/work/teaching/qtm285-materials` stands on `tlda/qtm285-book`
 * - its `_quarto.yml` (`book.chapters`, "Prediction, Inference, and
 *   Causality") yields the same ordered items as this owner's served
 *   collection (22 live items plus `index.qmd` and the two part files)
 *
 * Recheck mechanically: compare `bookRootsFrom` over that file against the
 * served collection's items for this owner; a mismatch means the book moved
 * and this constant must be re-derived, not edited to taste. With no served
 * collection for this owner there is no primary at all: the index keeps its
 * existing order rather than promoting a carrier by guess.
 */
export const PRIMARY_BOOK_OWNER = 'qtm285-book'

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
export function primaryManifestError({ owner, revision, config }) {
  if (owner !== PRIMARY_BOOK_OWNER) return null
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
 * Every book collection on this server, derived live.
 *
 * Returns `{ collections, errors }`. `errors` carries one entry per owner
 * whose manifest could not be read or parsed — `{ owner, revision, cause }` —
 * for the existing visible error path. Valid no-book declarations appear in
 * neither array. Each collection carries `primary`, true for the
 * `PRIMARY_BOOK_OWNER` collection — the index pins it first and opens it.
 */
export async function deriveBookCollections() {
  const records = new Map((await listProjects()).map(project => [project.name, project]))
  const boundProjects = boundProjectSet()
  const names = [...records.keys()].filter(name => !records.get(name)?.archived)
  const survivors = []
  const errors = []
  for (let i = 0; i < names.length; i += SCAN_PARALLELISM) {
    const batch = await Promise.all(names.slice(i, i + SCAN_PARALLELISM).map(name => deriveOne(name, records, boundProjects)))
    for (const row of batch) {
      if (!row) continue
      // Two independent ifs, not if/else: a collection can stand alongside
      // a non-fatal error (today: an unreadable schedule, fail-open with
      // everything kept). No existing row carries both.
      if (row.collection) survivors.push(row.collection)
      if (row.error) errors.push(row.error)
    }
  }
  const collections = coalesceRepeatedCarriers(survivors)
    .map(collection => ({ ...collection, primary: collection.owner === PRIMARY_BOOK_OWNER }))
  collections.sort((a, b) => a.owner.localeCompare(b.owner))
  errors.sort((a, b) => a.owner.localeCompare(b.owner))
  return { collections, errors }
}
