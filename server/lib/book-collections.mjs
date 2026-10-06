/**
 * Books, derived live from the binding keys and the manifests.
 *
 * A BOOK IS A REPOSITORY WITH A MANIFEST. It is not a project, and it is not a project
 * that happens to carry one. Skip, 2026-10-03: *"tlda books are not tlda projects"*,
 * *"BRANCHES have document roots"*, *"tlda books have a project manifest of some kind /
 * the manifest is like, whatever yaml file specifies the book"*.
 *
 * Each bound project's binding carries a `bookKey` the daemon DERIVED from its own
 * `sourceDir` — the repository the worktree belongs to, and the Quarto config found from
 * it. Projects sharing a key are one book; the manifest in that repository says which of
 * them are members and in what order. Nothing is stored and nothing is configured: a
 * relink re-derives the same key, and there is nowhere in the key to put an item list.
 *
 * WHAT THIS REPLACED, because the replacement only makes sense against it. Previously any
 * project whose accepted revision held a book declaration became a container, so one book
 * appeared as nine rows — a markdown storyboard, a preview-loop test and four copies of
 * the course all qualified — and `PRIMARY_BOOK_OWNER` had to name the live one by hand,
 * because "neither a title match nor a build date can tell". Grouping by repository
 * removes that question rather than answering it.
 *
 * And membership was resolved by ranking every root-bound record on earth by
 * `lastBuildSuccess`. Measured 2026-10-06: twenty-one projects were bound to one of his
 * twenty-five items without being that item's project, twelve of them competing for his
 * front page, and two were winning — his sampling chapter served from a control fixture
 * whose copy of it had probe markers written into the prose, and his calibration homework
 * from a seventeen-day-old build in a `/tmp` classroom fence. Candidates now come only
 * from the book's own group, so a project in another repository cannot take a slot however
 * recently it built.
 *
 * Nothing is cached: every read resolves the records, the keys and the manifest, so a
 * manifest edit takes effect on the next read.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listProjects, outputDir, readQuartoConfigAtBuildTree, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { CONFIG_DIR } from '../../shared/config.mjs'
import { bookItemProjectName, bookItemTitle, bookRootsFrom, bookRootLevelsFrom } from '../../shared/quarto-project-config.mjs'
import { annotateReleased, parseScheduleData, releasedSources, scheduleToday, scheduleYear } from './book-release.mjs'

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
 * The book each bound project belongs to, as the daemon derived it.
 *
 * `{ project -> "<repository>\0<manifestPath>" }` over every binding row carrying a
 * `bookKey`. The key is DERIVED by the daemon from the binding's own `sourceDir` — the
 * repository the worktree belongs to, and the Quarto config found from it — so a relink
 * re-derives the same key rather than inheriting a stale one, and there is nowhere in it
 * to put an item list or an order.
 *
 * An omitted `bookKey` means UNKNOWN, never "not in a book": a binding whose `sourceDir`
 * is gone, is not a git repository, or holds no Quarto config reports none, and so does a
 * daemon too old to derive one. All of those are ordinary states, and a project with no
 * key is simply in no group.
 *
 * AND THE SAME RULE APPLIES TO THE WHOLE REGISTRY, which is why `reported` comes back
 * alongside the keys. A registry holding bindings of which NONE carries a key cannot tell
 * "no books on this server" from "no daemon has told me yet", and it must not answer the
 * first. Measured 2026-10-06, the hard way: the server half of this change was deployed
 * while the daemon that derives the key was still on an older release, so every row
 * arrived without one, and `deriveBookCollections` served `{ collections: [], errors: [] }`
 * — Skip's book gone from the index and his twenty chapters scattered to loose rows, with
 * nothing anywhere saying why. The code this replaced had exactly this guard and it was
 * deleted with the ladder it was protecting.
 */
export function bookKeysByProject() {
  const empty = { keys: new Map(), reported: 0, daemonsWithKeys: [], daemonsWithout: [] }
  try {
    const path = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH || join(CONFIG_DIR, 'server-source-bindings.json')
    if (!existsSync(path)) return empty
    const bindings = JSON.parse(readFileSync(path, 'utf8'))?.bindings
    if (!bindings || typeof bindings !== 'object') return empty
    const rows = Object.values(bindings)
    const keys = new Map()
    // Which daemon reported each row, split by whether its rows carried keys. A reader
    // asking "why are there no books" otherwise spends three commands and a symlink read
    // to find out which daemon is behind; the registry already knows and can say.
    const daemonsWithKeys = new Set()
    const daemonsWithout = new Set()
    for (const row of rows) {
      const project = row?.project
      const repository = row?.bookKey?.repository
      const manifestPath = row?.bookKey?.manifestPath
      const daemon = typeof row?.daemonKey === 'string' ? row.daemonKey : '(unnamed daemon)'
      if (typeof project !== 'string' || typeof repository !== 'string' || typeof manifestPath !== 'string') {
        daemonsWithout.add(daemon)
        continue
      }
      keys.set(project, `${repository}\0${manifestPath}`)
      daemonsWithKeys.add(daemon)
    }
    return {
      keys,
      reported: rows.length,
      daemonsWithKeys: [...daemonsWithKeys].sort(),
      daemonsWithout: [...daemonsWithout].sort(),
    }
  } catch {
    return empty
  }
}

/**
 * Whether `record` is the project whose LIVE ROOT is `item`.
 *
 * This is §3 of his book model as a predicate — *"on the branch for manifest item X, X is
 * the live root"* — and the second clause is §5, the dead boundary: a project that also
 * declares another book root has not cut that edge, so it is not any single item's
 * project. That one clause is what excludes a book-as-project record, which declares every
 * item in the manifest and would otherwise be a candidate for all of them.
 *
 * It deliberately does NOT require the item to be the project's only root. §12 allows
 * additional non-manifest roots — *"like any other project, they can have additional roots
 * added as like, markdown in chat or whatever ... not part of the book / part of the
 * project"* — so an item project with a dropped markdown beside it is still that item's
 * project.
 */
function isLiveRootFor(record, item, manifestItems) {
  if (!rootBound(record, item)) return false
  const roots = Array.isArray(record?.documentRoots) ? record.documentRoots : []
  const declared = roots.map(entry => (typeof entry === 'string' ? entry : entry?.path))
  if (record?.mainFile && !declared.includes(record.mainFile)) declared.push(record.mainFile)
  return !declared.some(path => path !== item && manifestItems.has(path))
}

/**
 * One manifest item's project within its own book, or the honest reason there is none.
 *
 * Candidates are drawn ONLY from the book's own group, so a project in another repository
 * can never take a slot in this book however recently it built. That is the whole of the
 * repair: the previous resolution ranked every root-bound record on earth by
 * `lastBuildSuccess`, and on 2026-10-06 it was serving `chapters/chapter-sampling.qmd`
 * from a control fixture at `~/work/control-sampling` whose copy of that chapter had
 * probe markers written into the prose, and `homework/homework-calibration.qmd` from a
 * seventeen-day-old build in a `/tmp` classroom fence. Measured the same day: 21 projects
 * were bound to one of his 25 items without being that item's project, twelve of them
 * competing for his front page.
 *
 * NOTHING IS RANKED. Two candidates in one group is `ambiguous` and says both names: a
 * tie-break is how the old ladder justified itself, and a book with two projects claiming
 * one chapter is a condition to report rather than a choice to make.
 */
export function resolveBookMember(item, { names, records, manifestItems }) {
  const candidates = names
    .filter(name => isLiveRootFor(records.get(name), item, manifestItems))
    .sort()
  if (candidates.length === 1) return { name: candidates[0], record: records.get(candidates[0]), state: 'linked' }
  if (candidates.length > 1) return { name: candidates[0], record: records.get(candidates[0]), state: 'ambiguous', candidates }
  return { name: bookItemProjectName(item), record: null, state: 'no-project' }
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

/**
 * The project in a group that carries the whole manifest, or null.
 *
 * TRANSITIONAL, AND IT GOES AWAY. The index anchors a book container on its owner
 * project's row (`src/App.tsx:1160-1165`: "a collection whose owner has no row renders no
 * container"), so a collection with no owner-shaped identity renders nothing and its
 * members scatter to the top level. Until the client can anchor a container on a book
 * rather than on a project, the collection still reports one.
 *
 * It is NOT membership and it is not identity. The group's identity is its key; this is a
 * display anchor the client happens to need, it is derived rather than configured, and it
 * is exactly the record that `isLiveRootFor` excludes from being anyone's member. When the
 * client stops needing it, this function and the field both go.
 */
function manifestCarrierIn(names, records, manifestItems) {
  if (manifestItems.size === 0) return null
  const carriers = names.filter(name => {
    const roots = Array.isArray(records.get(name)?.documentRoots) ? records.get(name).documentRoots : []
    const declared = new Set(roots.map(entry => (typeof entry === 'string' ? entry : entry?.path)))
    for (const item of manifestItems) if (!declared.has(item)) return false
    return true
  }).sort()
  return carriers[0] || null
}

/**
 * Every book on this server, derived live from the binding keys and the manifests.
 *
 * A BOOK IS A REPOSITORY WITH A MANIFEST, not a project that happens to carry one. That
 * is the whole change. Previously any project whose accepted revision held a book
 * declaration became a container, which is how nine rows appeared for one book — a
 * markdown storyboard, a preview-loop test and four copies of his course all qualified —
 * and why `PRIMARY_BOOK_OWNER` had to be pinned by hand, because "neither a title match
 * nor a build date can tell the live one". Grouping by the derived key removes the
 * question instead of answering it.
 *
 * MEMBERSHIP IS THE MANIFEST AND NOTHING ELSE. Candidates come only from the book's own
 * group, so a project in another repository cannot take a slot however recently it built.
 * The ladder this replaces ranked every root-bound record by `lastBuildSuccess`, and on
 * 2026-10-06 it was serving his sampling chapter from a control fixture whose copy had
 * probe markers in the prose, and his calibration homework from a seventeen-day-old build
 * in a `/tmp` classroom fence. Twenty-one projects were bound to one of his items without
 * being that item's project; twelve of them were competing for his front page.
 *
 * Returns `{ collections, errors }`. A group whose manifest declares no items is not a
 * book and appears in neither array — most repositories are not books.
 */
export async function deriveBookCollections() {
  const records = new Map((await listProjects()).filter(project => !project?.archived).map(project => [project.name, project]))
  const { keys, reported, daemonsWithout } = bookKeysByProject()
  const collections = []
  const errors = []
  // AN INCOMPLETE ROLLOUT SAYS SO RATHER THAN SERVING AN EMPTY INDEX. Bindings reported
  // but not one key derived is the shape of a daemon older than this field — it cannot
  // mean there are no books, and answering as though it did is how a deploy removed
  // Skip's book from his index with no error to read.
  if (reported > 0 && keys.size === 0) {
    errors.push({
      owner: null,
      revision: null,
      cause: `No book key on any of the ${reported} reported source bindings, so no book can be derived. `
        + `Reported by: ${daemonsWithout.join(', ') || '(none named)'}. `
        + 'A daemon that predates the derived book key reports none; books reappear when it next reports.',
    })
    return { collections, errors }
  }
  const groups = new Map()
  for (const [name, key] of keys) {
    if (!records.has(name)) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(name)
  }
  for (const [key, names] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    names.sort()
    // THE MANIFEST COMES FROM A MEMBER'S BUILD TREE, in a deterministic order, and the
    // first member that yields one wins. No ranking: the manifest is repository state
    // that Git reconciles across the item branches, so any member's build tree is an
    // answer, and sorting by name makes it the SAME answer on every read rather than one
    // that moves with build times.
    let manifest = null
    for (const name of names) {
      let revision
      try {
        revision = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))?.sourceRevision || null
      } catch (error) {
        errors.push({ owner: name, revision: null, cause: error?.message || String(error) })
        continue
      }
      if (!revision) continue
      let read
      try {
        read = await readQuartoConfigAtBuildTree(name, revision)
      } catch (error) {
        // Named rather than skipped: a malformed build-tree trailer or unreadable YAML is
        // a fact about that revision, and swallowing it here is how a book silently loses
        // its manifest and takes every member's TOC with it.
        errors.push({ owner: name, revision, cause: error?.message || String(error) })
        continue
      }
      if (read.config) {
        manifest = { readFrom: name, revision, buildTree: read.buildTree, ...read.config }
        break
      }
    }
    if (!manifest) continue
    const items = bookRootsFrom(manifest.parsed)
    if (items.length === 0) continue
    const manifestItems = new Set(items)
    const levels = bookRootLevelsFrom(manifest.parsed)
    const members = items.map(item => {
      const resolved = resolveBookMember(item, { names, records, manifestItems })
      return {
        item,
        name: resolved.name,
        title: resolved.state === 'linked'
          ? (servedMemberTitle(resolved.name) || resolved.record?.title || bookItemTitle(item))
          : (resolved.record?.title || bookItemTitle(item)),
        level: levels.get(item) || 'chapter',
        state: resolved.state,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      }
    })
    // RELEASE FLAGS, preserved exactly, and read at the SAME revision as the manifest so
    // the two cannot skew — which is why they come from `manifest.readFrom` rather than
    // from whichever member happens to be freshest. Absence is a valid no-schedule answer
    // and keeps everything. A present schedule that cannot be read is a visible error and
    // the book still stands, fail-open: a filter that cannot read its rule must never hide
    // his taught chapters.
    let released = null
    try {
      const blobs = await (await sourceLifecycleStore(manifest.readFrom))
        .readRevisionFiles(manifest.revision, ['bin/generate-index.py', 'index.qmd'])
      const pyText = blobs.get('bin/generate-index.py')?.toString('utf8') || null
      const indexText = blobs.get('index.qmd')?.toString('utf8') || null
      if (pyText && indexText) {
        const { dates, entries } = parseScheduleData(pyText)
        released = releasedSources({ dates, entries, year: scheduleYear(indexText), today: scheduleToday() })
      }
    } catch (error) {
      errors.push({ owner: manifest.readFrom, revision: manifest.revision, cause: `schedule unreadable: ${error?.message || error}` })
    }
    const flags = released ? annotateReleased(items, levels, released) : null
    for (const member of members) member.released = flags ? flags.get(member.item) !== false : true
    collections.push({
      key,
      owner: manifestCarrierIn(names, records, manifestItems),
      manifestRev: manifest.revision,
      manifestReadFrom: manifest.readFrom,
      buildTree: manifest.buildTree,
      title: bookTitleFrom(manifest.parsed),
      members,
    })
  }
  // PRESENTATION ONLY, and it replaces a hardcoded constant with a derived order. The
  // pinned `PRIMARY_BOOK_OWNER` existed because nothing in the data could tell which book
  // was the live one. Something can now: a book whose members mostly resolve is being
  // worked in, and a copy of someone's book in a scratch directory has one linked member
  // out of forty-odd. Measured 2026-10-06: his book 18 linked of 25, the five copies 0 or
  // 1 of 42–43. This decides row order and nothing else — it has no authority over
  // membership, identity or builds (§18: display status has no compilation authority).
  const linkedCount = collection => collection.members.filter(member => member.state === 'linked').length
  collections.sort((a, b) => linkedCount(b) - linkedCount(a) || String(a.key).localeCompare(String(b.key)))
  for (const [index, collection] of collections.entries()) collection.primary = index === 0
  errors.sort((a, b) => String(a.owner).localeCompare(String(b.owner)))
  return { collections, errors }
}
