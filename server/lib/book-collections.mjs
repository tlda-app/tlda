/**
 * Book collections, derived live from accepted manifests.
 *
 * A collection is a project whose ACCEPTED revision carries a Quarto config
 * declaring book items — unless the project is itself one of those items or
 * binds none of them, in which case it is a member or a non-book declarer,
 * not another container for the same manifest — paired with those items in
 * manifest order. Nothing is stored: every read resolves the owner's
 * accepted revision, reads its manifest bytes, and computes the member list.
 * A manifest edit takes effect on the next read.
 *
 * Establishment is the live manifest yielding items — not a project shape, a
 * stored member list, or the creation-era `sourceOwner` field (withdrawn as
 * membership in 8982946: the sets differ in both directions). Names are
 * computed from manifest paths by `bookItemProjectName`, the same rule the
 * `book link` creator used — a candidate, never proof of binding. Binding is
 * validated per member against the current project record.
 */

import { listProjects, readProject, readQuartoConfigAtRevision, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { bookItemProjectName, bookItemTitle, bookRootsFrom, bookRootLevelsFrom } from '../../shared/quarto-project-config.mjs'

// Git spawns are ~8.5ms per file and one owner costs one batched spawn; the
// scan still fans out over every project with an accepted revision, so it runs
// bounded rather than all at once.
const SCAN_PARALLELISM = 8

function rootBound(record, item) {
  if (record?.mainFile === item) return true
  const roots = Array.isArray(record?.documentRoots) ? record.documentRoots : []
  return roots.some(entry => (typeof entry === 'string' ? entry : entry?.path) === item)
}

async function deriveOne(name, records) {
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
  if (items.length === 0) return null
  // A project that is itself an item of the manifest it carries is a member,
  // not another container for that same manifest — measured: three ordinary
  // items derive byte-identical repeats of the owner's book. Self-naming
  // catches current members; unbound catches removed ones whose configs
  // still declare the book but whose records bind none of it. Both relations
  // already exist — item naming for members, rootBound for binding — so this
  // adds no counts, no hardcodes, and no registry.
  const selfNamed = items.some(item => bookItemProjectName(item) === name)
  const bound = items.some(item => rootBound(record, item))
  if (selfNamed || !bound) return null
  const levels = config ? bookRootLevelsFrom(config.parsed) : new Map()
  const members = []
  for (const item of items) {
    const memberName = bookItemProjectName(item)
    const record = records.get(memberName) || null
    members.push({
      item,
      name: memberName,
      title: record?.title || bookItemTitle(item),
      level: levels.get(item) || 'chapter',
      state: !record ? 'no-project' : rootBound(record, item) ? 'linked' : 'root-mismatch',
    })
  }
  return { collection: { owner: name, manifestRev: revision, members } }
}

/**
 * Every book collection on this server, derived live.
 *
 * Returns `{ collections, errors }`. `errors` carries one entry per owner
 * whose manifest could not be read or parsed — `{ owner, revision, cause }` —
 * for the existing visible error path. Valid no-book declarations appear in
 * neither array.
 */
export async function deriveBookCollections() {
  const records = new Map((await listProjects()).map(project => [project.name, project]))
  const names = [...records.keys()].filter(name => !records.get(name)?.archived)
  const collections = []
  const errors = []
  for (let i = 0; i < names.length; i += SCAN_PARALLELISM) {
    const batch = await Promise.all(names.slice(i, i + SCAN_PARALLELISM).map(name => deriveOne(name, records)))
    for (const row of batch) {
      if (!row) continue
      if (row.collection) collections.push(row.collection)
      else if (row.error) errors.push(row.error)
    }
  }
  collections.sort((a, b) => a.owner.localeCompare(b.owner))
  errors.sort((a, b) => a.owner.localeCompare(b.owner))
  return { collections, errors }
}
