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
 */

import { listProjects, readProject, readQuartoConfigAtRevision, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { bookItemProjectName, bookItemTitle, bookRootsFrom, bookRootLevelsFrom } from '../../shared/quarto-project-config.mjs'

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
  // not another container for that same manifest — measured on ordinary
  // items deriving byte-identical repeats of the owner's book. The naming
  // relation already exists for members, so this adds no counts, no
  // hardcodes, and no registry.
  const selfNamed = items.some(item => bookItemProjectName(item) === name)
  if (selfNamed) return null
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
  return { collection: { owner: name, manifestRev: revision, title: bookTitleFrom(config?.parsed), members } }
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
  const survivors = []
  const errors = []
  for (let i = 0; i < names.length; i += SCAN_PARALLELISM) {
    const batch = await Promise.all(names.slice(i, i + SCAN_PARALLELISM).map(name => deriveOne(name, records)))
    for (const row of batch) {
      if (!row) continue
      if (row.collection) survivors.push(row.collection)
      else if (row.error) errors.push(row.error)
    }
  }
  const collections = coalesceRepeatedCarriers(survivors)
  collections.sort((a, b) => a.owner.localeCompare(b.owner))
  errors.sort((a, b) => a.owner.localeCompare(b.owner))
  return { collections, errors }
}
