/**
 * Project metadata storage.
 *
 * Projects live in server/projects/{name}/:
 *   project.json  — metadata (name, title, mainFile, pages, buildStatus, ...)
 *   source/       — uploaded tex/bib/sty/cls files
 *   output/       — build output (SVGs, lookup.json, macros.json, proof-info.json)
 *   build.log     — last build log
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, unlinkSync, realpathSync, renameSync, statSync } from 'fs'
import { access, cp, mkdir, open as openFile, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'fs/promises'
import { join, relative, dirname } from 'path'
import { createHash, randomUUID } from 'crypto'
import { isSourceFilePath, isIgnoredSourceDir, normalizeSourceManifest, referencedRootsFromPaths, sourceManifestContext } from '../../shared/source-manifest.mjs'
import {
  projectPartsManifestPath as partsManifestPathForRoot,
  readProjectPartsManifest as readPartsManifestForRoot,
  readProjectPartsManifestAsync as readPartsManifestForRootAsync,
  recoverProjectPartsManifest as recoverPartsManifestForRoot,
  writeProjectPartsManifest as writePartsManifestForRoot,
} from './project-parts-scanner.mjs'
import { resolveContainedPath } from './path-containment.mjs'
import { createSourceLifecycleStore } from './source-lifecycle.mjs'
import { createSourceGitStore } from './source-git-store.mjs'
import { ProjectFilesStoreClient } from './project-files-store-client.mjs'
import { resolveFromProjects } from './project-former-names.mjs'
import { buildFormatOf, defaultTexTarget, formatForDocumentPath } from '../../shared/document-roots.mjs'
import { documentAxes } from '../../shared/document-formats.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { scanTexDependencyClosure } from '../../shared/tex-deps.mjs'
import { documentRootsIn, documentRootsToDeclare, normalizeDocumentRoots } from '../../shared/document-roots.mjs'
import { coalesceInflight } from '../../shared/inflight-coalesce.mjs'
import { readSourceScanText } from './source-scan-text.mjs'
import { isDeepStrictEqual } from 'node:util'
import { BOOK_NAMES, QUARTO_NAMES } from '../../shared/quarto-project-config.mjs'
import { parse as parseYaml } from 'yaml'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { allowCreatedProjectRoom, withRoomDisposed } from './sync-rooms.mjs'

let projectsDir = null
let projectFilesDb = null
const projectPathOverrides = new Map()
const sourceReplacementLocks = new Map()
const projectStoreLocks = new Map()
const projectStoreReservations = new Set()
const documentRootScans = new Map()

export function serializeProjectStoreOperation(name, operation) {
  projectStoreReservations.add(name)
  const previous = projectStoreLocks.get(name) || Promise.resolve()
  const current = previous.then(operation, operation)
  const tracked = current.finally(() => {
    if (projectStoreLocks.get(name) === tracked) {
      projectStoreLocks.delete(name)
      projectStoreReservations.delete(name)
    }
  }).catch(() => {})
  projectStoreLocks.set(name, tracked)
  return current
}

export function setProjectPathOverride(name, root = null) {
  if (root) projectPathOverrides.set(name, root)
  else projectPathOverrides.delete(name)
}

export async function initProjectStore(dir) {
  if (projectFilesDb) await projectFilesDb.close()
  projectsDir = dir
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  projectFilesDb = new ProjectFilesStoreClient(dir)
  await projectFilesDb.ready()
}

export function getProjectsDir() {
  return projectsDir
}

export async function closeProjectStore() {
  if (!projectFilesDb) return
  await projectFilesDb.close()
  projectFilesDb = null
}
export async function listProjects() {
  if (!projectFilesDb) throw new Error('project store is not initialized')
  return (await projectFilesDb.listProjects()).map(({ sourceDir: _sourceDir, ...project }) => project)
}


// A project's documents are exactly its declared roots; `mainFile` is only the
// document opened by default (Skip, 2026-11-30: "all docs were supposed to be
// equal"). A record from before that rule implies its main file as a root: with
// no roots declared at all, or with declared roots that leave it out, which the
// daemon used to make up for by adding a TeX primary only when it happened to
// know `mainFile` (and when it did not, eiv-paper published 3 of its 118 files).
// This writes the main file into the roots of every such active record, once:
// the rule is the only test, so a migrated record is never touched again.
// Projections are their owner's to declare and are left alone.
export async function declareMainFileRoots({ log = console } = {}) {
  const changed = []
  for (const project of await listProjects()) {
    if (!project?.name || project.archived || project.sourceOwner || !project.mainFile) continue
    const declared = Array.isArray(project.documentRoots) ? project.documentRoots : []
    const paths = declared.map(root => typeof root === 'string' ? root : root?.path)
    if (paths.includes(project.mainFile)) continue
    let updated
    try {
      const documentRoots = normalizeDocumentRoots([...declared, project.mainFile], { existing: declared })
      updated = await updateProject(project.name, { documentRoots }, { expected: { documentRoots: project.documentRoots, mainFile: project.mainFile } })
    } catch (error) {
      // A record that changed under this, or will not normalize, is left as it
      // is and said; the server still starts, and the next start tries again.
      log.warn?.(`[project-store] ${project.name}: main file ${project.mainFile} not declared as a root: ${error?.message || error}`)
      continue
    }
    if (!updated) continue
    changed.push(project.name)
    log.info?.(`[project-store] ${project.name}: declared its main file ${project.mainFile} as a document root (roots were ${JSON.stringify(paths)})`)
  }
  return changed
}

export async function readProjectMeta() {
  if (!projectFilesDb) throw new Error('project store is not initialized')
  return projectFilesDb.projectMeta()
}

export async function readProject(name) {
  if (!projectFilesDb) throw new Error('project store is not initialized')
  const project = await projectFilesDb.readProject(name)
  if (!project) return project
  const { sourceDir: _sourceDir, ...sharedProject } = project
  // The three axes come out of the read path COMPUTED, not out of the record
  // stored. Every reader gets them — including the project API response — and
  // no project has to be migrated to acquire them.
  //
  // The alternative was to write them onto each project.json once. That is the
  // shape the RC branch shipped, and it is why the RC has never been run
  // against a store that already had anything in it: it paired stored axes with
  // a startup assertion, so one project still carrying `format` stopped
  // initProjectStore outright and the server did not start. A record carrying
  // both shapes was rejected too, so the conversion could not even be staged
  // across two passes.
  //
  // Deriving removes that whole class. There is no migration to run once,
  // nothing to leave half-done, and re-running converges because nothing was
  // written. It is Skip's rule one field over — document roots are a computed
  // property of the branch, and so are these.
  //
  // `documentAxes` prefers axes already on the record, so an explicitly-declared
  // project keeps its own answer and this only fills the gap.
  return { ...sharedProject, ...documentAxes(sharedProject) }
}

// The project a name refers to now: `{ current, former }`, or null for a name
// no project has or had. The one lookup for a name that may be a former one
// (project-former-names.mjs).
export async function resolveProjectName(name) {
  if (!projectFilesDb) throw new Error('project store is not initialized')
  return projectFilesDb.resolveProjectName(name)
}

// A rename's project_files rows (S4): the worker owns that database.
export async function renameProjectFiles(from, to) {
  if (!projectFilesDb) throw new Error('project store is not initialized')
  return projectFilesDb.renameProject(from, to)
}

// The project holding `name` as a former name, read from disk, or null.
export function formerNameHolder(name) {
  if (!existsSync(projectsDir)) return null
  const projects = []
  for (const entry of readdirSync(projectsDir)) {
    try { projects.push(JSON.parse(readFileSync(join(projectsDir, entry, 'project.json'), 'utf8'))) } catch {}
  }
  const resolved = resolveFromProjects(projects.filter(project => project?.name !== name), name)
  return resolved?.former ? resolved.current : null
}

/**
 * The Quarto config of a revision's named build inputs, or its own config
 * when it names no build tree. Never read a mutable checkout.
 * A filtered source revision can carry its parent's config while naming newer
 * full inputs; both native rendering and book membership must read those inputs.
 *
 * ONE batched blob read, not a materialization: the four candidate names go in
 * one `readRevisionFiles` call. The name order and the pointer rule are the
 * same rule `liveRootsDeclaredAt` (build-dispatch.mjs) reads by — `_quarto.yml`
 * is a git symlink in this course (mode 120000, whose bytes are the target
 * path), so a pointer string is not a config and the first object declaring a
 * project or a book wins.
 *
 * Throws naming project/revision/cause when the read itself fails or the bytes
 * are not YAML. Absence (no revision, no candidates, no declaring config)
 * returns null and is a valid no-book answer, not an error.
 */
// The slides profile read in the same batch as the config, from the same
// tree: the deck sources the book lists, for link routing (book-collections).
function slidesProfileFrom(blobs, slidesNames, project, configRevision, revision) {
  for (const name of slidesNames) {
    const bytes = blobs.get(name)
    if (!bytes) continue
    try {
      return parseYaml(bytes.toString('utf8')) || null
    } catch (error) {
      throw new Error(`${project}: ${name} at ${configRevision} (source ${revision}) is not readable as YAML: ${error?.message || error}`)
    }
  }
  return null
}

export async function readQuartoConfigAtRevision(project, revision) {
  if (!revision) return null
  const names = [...QUARTO_NAMES, ...BOOK_NAMES]
  const slidesNames = ['_quarto-slides.yml', '_quarto-slides.yaml']
  let blobs
  let configRevision = revision
  let namedConfigPaths = null
  try {
    const lifecycle = await sourceLifecycleStore(project)
    const meta = await (await lifecycle.gitRepository()).readCommitMeta(revision)
    if (!meta?.date) throw new Error('commit metadata is unreadable')
    const buildTree = parseBuildTreeTrailer(meta?.message)
    if (buildTree) {
      const inputs = await lifecycle.readRevision(buildTree)
      if (!inputs) throw new Error(`named build tree ${buildTree} is unavailable`)
      configRevision = buildTree
      namedConfigPaths = new Set(inputs.files.map(entry => entry.path).filter(path => names.includes(path)))
    }
    blobs = await lifecycle.readRevisionFiles(configRevision, [...names, ...slidesNames])
    for (const path of namedConfigPaths || []) {
      if (blobs.get(path) == null) throw new Error(`${path} is unreadable in named build tree ${configRevision}`)
    }
  } catch (error) {
    throw new Error(`${project}: could not read its accepted manifest at ${revision}: ${error?.message || error}`)
  }
  for (const name of names) {
    const bytes = blobs.get(name)
    if (!bytes) continue
    let parsed
    try {
      parsed = parseYaml(bytes.toString('utf8'))
    } catch (error) {
      throw new Error(`${project}: ${name} at ${configRevision} (source ${revision}) is not readable as YAML: ${error?.message || error}`)
    }
    if (parsed?.project || parsed?.book) return { rel: name, parsed, sourceRevision: revision, configRevision, slidesProfile: slidesProfileFrom(blobs, slidesNames, project, configRevision, revision) }
  }
  return null
}

// No default for mainFile. A caller that does not name one does not know one,
// and stamping `main.tex` on it invents a fact: `project link --format slides`
// created every deck with a declared TeX main it has never had, which is how
// both imagined-randomization projects got a mainFile that does not exist.
// Undeclared is a state the build tolerates; declared-and-absent is an error.
// Readers that need a LaTeX name still fall back to `main.tex` at read time.
/**
 * A project's format is DERIVED from its main file when the caller does not say.
 *
 * It used to default to `svg` outright, and `svg` means "build this with LaTeX".
 * So the fallback for "I was not told what this is" was "run pdflatex on it" —
 * observed end to end, not inferred: a project whose main file was a `.pdf`
 * arrived as `format: 'svg'` with its own root coerced to `svg` too, was handed
 * to the LaTeX runner, and failed with `DVI file not created`, a message naming
 * the symptom and never the cause.
 *
 * `formatForDocumentPath` is the same map that already decides a document
 * ROOT's format, so this makes the project agree with its own documents instead
 * of guessing separately. It is Skip's rule one field over — document roots are
 * a computed property of the branch, and so is this.
 *
 * `svg` remains the last resort, for a project with no main file at all. An
 * explicit `format` still wins over both: every current caller that cares passes
 * one, and the ones that do not are LaTeX projects whose `.tex` derives to `svg`
 * anyway, so no existing caller changes behaviour.
 */
function formatForNewProject(mainFile, format) {
  return format || formatForDocumentPath(mainFile) || 'svg'
}

export function createProject({ name, title, mainFile, format = null, documentRoots = null }) {
  const dir = join(projectsDir, name)
  if (projectStoreReservations.has(name) || existsSync(join(dir, 'project.json'))) {
    throw new Error(`Project "${name}" already exists`)
  }
  const holder = formerNameHolder(name)
  if (holder) throw new Error(`Project name "${name}" is reserved: it is a former name of project "${holder}", and its links lead there`)

  const declaredRoots = normalizeDocumentRoots(documentRoots, {
    mainFile: Array.isArray(documentRoots) && documentRoots.length === 0 ? null : mainFile,
    mainFormat: format,
  })
  mkdirSync(join(dir, 'source'), { recursive: true })
  mkdirSync(join(dir, 'output'), { recursive: true })

  // The record's format is the one its declared roots' build is owned by.
  format = buildFormatOf({ documentRoots: declaredRoots }) || formatForNewProject(mainFile, format)
  const project = {
    name,
    title: title || name,
    ...(mainFile && { mainFile }),
    format,
    documentRoots: declaredRoots,
    pages: 0,
    createdAt: new Date().toISOString(),
    lastBuild: null,
    buildStatus: 'none',
  }

  writeFileSync(join(dir, 'project.json'), JSON.stringify(project, null, 2))
  allowCreatedProjectRoom(`doc-${name}`)
  return project
}

export async function updateProject(name, updates, condition = null) {
  if (Object.prototype.hasOwnProperty.call(updates, 'clientSourceManifest')) {
    throw new Error('clientSourceManifest is stored in project_files; use updateClientSourceManifest()')
  }
  if (!projectFilesDb) throw new Error('project store is not initialized')
  const project = await projectFilesDb.updateProject(name, { ...updates, sourceDir: undefined }, condition)
  if (!project) return project
  const { sourceDir: _sourceDir, ...sharedProject } = project
  return sharedProject
}

// Clicked checkout documents and filed uploads add one member to the current
// declaration. Neither caller may replace it with a list read before the click.
// `format` states a format the path's type does not imply (a filed Lean file).
export async function addProjectDocumentRoot(name, path, format = null) {
  const normalized = typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^\.\//, '') : ''
  if (!normalized || normalized.startsWith('/') || normalized.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Object.assign(new Error(`${name}: invalid project document path ${JSON.stringify(path)}`), { status: 400 })
  }
  return serializeProjectStoreOperation(name, async () => {
    const project = await readProject(name)
    if (!project) throw Object.assign(new Error(`Project ${name} not found`), { status: 404 })
    const roots = documentRootsToDeclare({ existing: project.documentRoots, projectExists: true })
    let documentRoots
    try {
      documentRoots = normalizeDocumentRoots([...roots, format ? { path: normalized, format } : normalized])
    } catch (error) {
      throw Object.assign(error, { status: 400 })
    }
    if (isDeepStrictEqual(documentRoots, project.documentRoots)) return project
    return updateProject(name, {
      documentRoots,
    }, { expected: { documentRoots: project.documentRoots, mainFile: project.mainFile, format: project.format } })
  })
}

/**
 * Snapshot the mutable source-transaction surfaces. The returned transaction
 * must be committed or rolled back exactly once. Rollback is deliberately not
 * best-effort: a restore failure is a fatal transaction failure.
 */
async function syncPath(path, durabilityProbe, label) {
  const file = await openFile(path, 'r')
  try {
    await file.sync()
    durabilityProbe?.(label, path)
  } finally {
    await file.close()
  }
}

async function syncTree(root, durabilityProbe) {
  if (!await pathExists(root)) return
  const rootStat = await stat(root)
  if (!rootStat.isDirectory()) {
    await syncPath(root, durabilityProbe, 'snapshot-file')
    return
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    await syncTree(join(root, entry.name), durabilityProbe)
  }
  await syncPath(root, durabilityProbe, 'snapshot-directory')
}

// The only mutable state under `.source-lifecycle`. `revisions/`, `blobs/` and
// `evidence/` are content-addressed and append-only — a transaction adds entries
// and never rewrites one — so copying them in order to be able to restore them
// protects nothing, because nothing damages them.
//
// It was not free. On `bregman` that copy was 14 GB of revision history against a
// 33 MB source tree, taken before `lifecycle.submit` had judged the push, and
// again in reverse on rollback. The daemon holds one in-flight source request per
// project, so it held that slot for the whole copy: measured rejection latencies
// of 14m 26s, 21m 10s and 53m 47s on 2026-08-17, for pushes whose answer was
// `stale-base`. And it worsened with use — every accepted push appends a revision,
// so the next push copies a larger history.
//
// A rolled-back transaction now leaves its revision directory and blobs behind.
// They are unreferenced: the restored `authority.json` and `operations.json` are
// the only things that name a revision, and a later submit of the same content
// writes the same content-addressed path. Orphans are inert, not garbage to
// collect.
const LIFECYCLE_MUTABLE_FILES = ['authority.json', 'operations.json']

async function snapshotLifecycleMutableState(lifecycleRoot, snapshot) {
  if (!await pathExists(lifecycleRoot)) return
  await mkdir(snapshot, { recursive: true })
  for (const file of LIFECYCLE_MUTABLE_FILES) {
    const from = join(lifecycleRoot, file)
    if (await pathExists(from)) await cp(from, join(snapshot, file), { preserveTimestamps: true })
  }
}

// Restore in place, one file at a time, through a rename. The path this replaces
// removed the live `.source-lifecycle` and copied the snapshot back over it, so a
// failure between the two lost the project's entire version history. Here the
// history is never unlinked, and each mutable file arrives whole or not at all.
async function restoreLifecycleMutableState(lifecycleRoot, snapshot) {
  if (!await pathExists(snapshot)) return
  await mkdir(lifecycleRoot, { recursive: true })
  for (const file of LIFECYCLE_MUTABLE_FILES) {
    const from = join(snapshot, file)
    const to = join(lifecycleRoot, file)
    if (!await pathExists(from)) {
      await rm(to, { force: true })
      continue
    }
    const pending = join(lifecycleRoot, `.${file}.rollback-${process.pid}-${randomUUID()}`)
    await cp(from, pending, { preserveTimestamps: true })
    await rename(pending, to)
  }
}

async function writeRecoveryJournal(snapshotRoot, journal, durabilityProbe) {
  const target = join(snapshotRoot, 'recovery.json')
  const pending = join(snapshotRoot, `.recovery.json.pending-${process.pid}-${randomUUID()}`)
  await writeFile(pending, JSON.stringify(journal, null, 2))
  await syncPath(pending, durabilityProbe, 'journal-temp-file')
  await rename(pending, target)
  await syncPath(target, durabilityProbe, 'journal-file')
  await syncPath(snapshotRoot, durabilityProbe, 'journal-directory')
}

export async function beginProjectSourceTransaction(name, { originalLocalHead = null, failJournalWrite = false, durabilityProbe = null } = {}) {
  const dir = projectDir(name)
  const id = randomUUID()
  const transactionRoot = join(dir, '.source-transactions')
  const snapshotRoot = join(transactionRoot, id)
  await mkdir(snapshotRoot, { recursive: true })
  const source = sourceDir(name)
  const metadata = join(dir, 'project.json')
  const lifecycleRoot = join(dir, '.source-lifecycle')
  const manifest = await readClientSourceManifest(name)
  if (await pathExists(source)) await cp(source, join(snapshotRoot, 'source'), { recursive: true, preserveTimestamps: true })
  await cp(metadata, join(snapshotRoot, 'project.json'), { preserveTimestamps: true })
  await writeFile(join(snapshotRoot, 'client-source-manifest.json'), JSON.stringify(manifest, null, 2))
  await snapshotLifecycleMutableState(lifecycleRoot, join(snapshotRoot, 'source-lifecycle'))
  await syncTree(snapshotRoot, durabilityProbe)
  await syncPath(transactionRoot, durabilityProbe, 'transaction-parent-directory')
  await syncPath(dir, durabilityProbe, 'project-directory')
  if (failJournalWrite) {
    await writeFile(join(snapshotRoot, '.recovery.json.pending-injected'), '{')
    throw new Error('Injected crash during recovery journal creation')
  }
  await writeRecoveryJournal(snapshotRoot, {
    version: 1,
    project: name,
    state: 'snapshot-ready',
    originalLocalHead,
  }, durabilityProbe)
  await syncPath(transactionRoot, durabilityProbe, 'transaction-parent-directory')
  await syncPath(dir, durabilityProbe, 'project-directory')
  let finished = false

  return {
    identity() {
      return { id, state: 'snapshot-ready' }
    },
    async recordRemotePlan(plan) {
      if (finished) throw new Error('Source transaction already finished')
      await writeRecoveryJournal(snapshotRoot, {
        version: 1,
        project: name,
        state: 'publish-pending',
        originalLocalHead,
        ...plan,
      }, durabilityProbe)
      return { id, state: 'publish-pending' }
    },
    async commit() {
      if (finished) throw new Error('Source transaction already finished')
      await rm(snapshotRoot, { recursive: true })
      finished = true
    },
    async rollback() {
      if (finished) throw new Error('Source transaction already finished')
      await rm(source, { recursive: true, force: true })
      if (await pathExists(join(snapshotRoot, 'source'))) await cp(join(snapshotRoot, 'source'), source, { recursive: true, preserveTimestamps: true })
      const metadataRestore = join(dir, `.project.json.rollback-${process.pid}-${Date.now()}`)
      await cp(join(snapshotRoot, 'project.json'), metadataRestore, { preserveTimestamps: true })
      await rename(metadataRestore, metadata)
      await restoreClientSourceManifestSnapshot(name, snapshotRoot)
      await restoreLifecycleMutableState(lifecycleRoot, join(snapshotRoot, 'source-lifecycle'))
      finished = true
      await rm(snapshotRoot, { recursive: true })
    },
    abandon() {
      if (finished) throw new Error('Source transaction already finished')
      finished = true
      return { id, state: 'recovery-required' }
    },
  }
}

export async function listProjectSourceRecoveries(name) {
  const root = join(projectDir(name), '.source-transactions')
  if (!await pathExists(root)) return []
  return Promise.all((await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(async entry => {
      const journal = join(root, entry.name, 'recovery.json')
      if (!await pathExists(journal)) return { id: entry.name, state: 'journal-incomplete' }
      return { id: entry.name, ...JSON.parse(await readFile(journal, 'utf8')) }
    }))
}

export async function rollbackProjectSourceRecovery(name, id) {
  const dir = projectDir(name)
  const snapshotRoot = join(dir, '.source-transactions', id)
  const source = sourceDir(name)
  const metadata = join(dir, 'project.json')
  await rm(source, { recursive: true, force: true })
  if (await pathExists(join(snapshotRoot, 'source'))) await cp(join(snapshotRoot, 'source'), source, { recursive: true, preserveTimestamps: true })
  const metadataRestore = join(dir, `.project.json.rollback-${process.pid}-${Date.now()}`)
  await cp(join(snapshotRoot, 'project.json'), metadataRestore, { preserveTimestamps: true })
  await rename(metadataRestore, metadata)
  await restoreClientSourceManifestSnapshot(name, snapshotRoot)
  await restoreLifecycleMutableState(join(dir, '.source-lifecycle'), join(snapshotRoot, 'source-lifecycle'))
}

export async function removeProjectSourceRecovery(name, id) {
  await rm(join(projectDir(name), '.source-transactions', id), { recursive: true })
}


export async function deleteProject(name) {
  const dir = resolveContainedPath(projectsDir, name)
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`Project "${name}" not found`)
  }
  return withRoomDisposed(`doc-${name}`, async () => {
    rmSync(dir, { recursive: true })
    await projectFilesDb.replace(name, [])
  })
}

export function projectDir(name) {
  return projectPathOverrides.get(name) || join(projectsDir, name)
}

/**
 * The project's REAL directory, ignoring any build-instance override.
 *
 * `projectDir` is overridden to the build instance while a build runs
 * (`bin/build-worker.mjs` calls setProjectPathOverride with the instance root),
 * because the render's inputs and outputs are supposed to be instance-local and
 * swapped in atomically. Durable per-project state is NOT instance-local: the
 * instance is scratch and is removed in a `finally`, so anything read from or
 * written to it during a build is read from the wrong copy or lost.
 *
 * Use this for state that outlives one build. The revision git under
 * `.source-lifecycle` is the case that made this necessary: asked through the
 * override it answered "this revision carries no files", because the instance's
 * copy has none of the objects.
 */
export function liveProjectDir(name) {
  return join(projectsDir, name)
}

export function sourceDir(name) {
  return join(projectDir(name), 'source')
}

export function outputDir(name) {
  return join(projectDir(name), 'output')
}

/**
 * Who has worked on a project's documents: the actors recorded on accepted
 * source revisions that changed one of its declared document roots.
 * Read-only: a project with no revision repository has none, and this never
 * creates one (sourceLifecycleStore's gitRepository() would).
 */
export async function projectRevisionActors(name) {
  const project = await readProject(name)
  if (!project) return []
  const gitDir = join(liveProjectDir(name), '.source-lifecycle', 'git')
  if (!existsSync(join(gitDir, 'HEAD'))) return []
  const roots = normalizeDocumentRoots(project.documentRoots || [], { existing: project.documentRoots })
  return createSourceGitStore({ gitDir }).revisionActors(name, roots.map(root => root.path))
}

// Dormant authority store for the lifecycle rollout. Current ingress paths do
// not call this until the revision contract is wired atomically in Phase B.
export async function sourceLifecycleStore(name, { existingProject = null, ...options } = {}) {
  const project = existingProject || await readProject(name)
  if (!project) throw new Error(`Project "${name}" not found`)
  return createSourceLifecycleStore({
    // liveProjectDir, not projectDir: this store is the durable revision git and
    // the operations journal. During a build projectDir is the instance, whose
    // .source-lifecycle has no objects — so readRevision answered "no files" and
    // commitSnapshot recorded no version at all. Measured on a probe project,
    // 2026-08-24: "No version recorded for this build: revision 13a9b708 carries
    // no files in the source repository", while ls-tree in the LIVE repository
    // listed both roots of that same revision.
    root: join(liveProjectDir(name), '.source-lifecycle'),
    // Names the refs inside the project's revision repository. The repository is
    // already per project, so this is not what keeps them apart — it is so that
    // somebody reading `git for-each-ref` in there sees which paper they are in.
    project: name,
    ...options,
  })
}

// Parts are SERVER state — the markdown the app materializes when someone opens
// a file from chat. They are deliberately never in a revision.
//
// They used to be rooted at sourceDir(name), which is the one directory defined
// as replaceable: publishBuildInstance renames the live `source/` aside and puts
// the build instance's copy in its place, and that copy is materialized from the
// revision. So every successful build silently took `parts/` and `.tlda/` with
// it. Nothing deleted them — nothing in the publish path can even see them —
// they were left behind by a directory swap.
//
// Measured on 2026-08-23 against six parts on one project: every one died at the
// first build publish after it was created, six for six, including three that
// survived a 2h40m gap between publishes together and died at the same one. A
// part created while builds run about once a minute lived 26 seconds.
//
// Rooting them at projectDir puts them beside the replaceable directories rather
// than inside one. The swap list is ['source', 'output', 'build-cache',
// 'build.log', 'latex.log'], so `<project>/parts` and `<project>/.tlda` are not
// paths it touches.
export function projectPartsRoot(name) {
  return projectDir(name)
}

export function projectPartsManifestPath(name) {
  return partsManifestPathForRoot(projectPartsRoot(name))
}

export async function readProjectPartsManifest(name) {
  if (!await readProject(name)) throw new Error(`Project "${name}" not found`)
  return readPartsManifestForRootAsync(projectPartsRoot(name))
}

/**
 * The absolute source paths of everything referenced into this project through
 * chat, newest first — the second seed of project membership.
 *
 * Absolute and on the AUTHOR'S machine, because that is what the chat chip
 * carried and what the parts manifest recorded. The server cannot relativize
 * them: it strips `sourceDir` from every shared project on purpose, so it does
 * not know where the tree lives. The client that holds the binding does that
 * and hands back project-relative paths.
 */
export async function referencedSourcePaths(name) {
  const manifest = await readProjectPartsManifest(name)
  const paths = []
  for (const part of manifest.parts || []) {
    const sourcePath = part?.metadata?.sourcePath
    if (typeof sourcePath === 'string' && sourcePath) paths.push(sourcePath)
  }
  return [...new Set(paths)]
}

export async function writeProjectPartsManifest(name, manifest) {
  if (!await readProject(name)) throw new Error(`Project "${name}" not found`)
  return writePartsManifestForRoot(projectPartsRoot(name), manifest)
}

export async function recoverProjectPartsManifest(name, options = {}) {
  if (!await readProject(name)) throw new Error(`Project "${name}" not found`)
  return recoverPartsManifestForRoot(projectPartsRoot(name), options)
}

/**
 * The membership context for a project, chat references included.
 *
 * Deliberately not folded into `readProject`, which is on every hot path here
 * and would gain two file reads per call. Membership is asked in three places
 * and they all already read the client manifest.
 *
 * THE CLOSURE SCAN IS REUSED while nothing it read has changed. This is reached
 * through `sourceLifecycleStore` from some fifty call sites (admission, build
 * dispatch, the source room, routes), and each call ran every referenced
 * root's include graph through the markdown and tex scanners again, on the
 * server's main thread. Measured on the testing server, 2026-10-20/21, from its
 * own lag profiles: of 121 s of sampled event-loop stall, 49 s were in
 * shared/markdown-deps.mjs (withoutInlineCode and its link and fence regexes)
 * on this path, and those stalls are what made admission replies reach the
 * daemon after its deadline (136 of 144 timed-out confirmations, median 44 s
 * late). The result is kept per project and used again only while the roots
 * are the same and every file the scan read still has the same size and
 * mtime; an edit, a deletion or a new root scans again.
 */
const membershipClosureCache = new Map()

function closureStillCurrent(entry, dir) {
  for (const [rel, { size, mtimeMs }] of entry.stats) {
    let st
    try { st = statSync(join(dir, rel)) } catch { return false }
    if (st.size !== size || st.mtimeMs !== mtimeMs) return false
  }
  return true
}

/** Test seam: forget cached closures, for a test that edits faster than mtime resolution. */
export function forgetMembershipClosures(name = null) {
  if (name) membershipClosureCache.delete(name)
  else membershipClosureCache.clear()
}

function closureScannerFor(root) {
  // A `.tex` root took `continue` here and reached nothing, while the push
  // path has always walked the tex closure. Membership was decided by the
  // side that could not see a figure: `\includegraphics` is the only edge
  // that reaches one.
  //
  // The same two traversals the push path uses, chosen the same way. No third
  // walk, and the include-graph/xr distinction is inherited from
  // `scanTexDependencyClosure` rather than restated here -- `\externaldocument`
  // is a link, not an edge, so two papers that cite each other stay two.
  return /\.tex$/i.test(root) ? scanTexDependencyClosure
    : /\.(?:md|markdown|qmd)$/i.test(root) ? scanMarkdownDependencyClosure
      : null
}

/**
 * Everything the given roots reach in `dir`, from the cache when nothing read
 * last time has changed, else scanned again and remembered under `name`.
 */
export function cachedClosureReach(name, roots, dir, { scan = (scanner, root) => scanner(root, dir) } = {}) {
  const key = [...roots].sort().join('\n')
  const cached = membershipClosureCache.get(name)
  if (cached && cached.key === key && closureStillCurrent(cached, dir)) return new Set(cached.reached)
  const reached = new Set(roots)
  const stats = new Map()
  const remember = rel => {
    if (stats.has(rel)) return
    try {
      const st = statSync(join(dir, rel))
      stats.set(rel, { size: st.size, mtimeMs: st.mtimeMs })
    } catch {
      // Not on disk now: remembered as such, so its appearance scans again.
      stats.set(rel, { size: -1, mtimeMs: -1 })
    }
  }
  for (const root of roots) {
    remember(root)
    const scanner = closureScannerFor(root)
    if (!scanner) continue
    try {
      // `files` is the union of source and assets on both sides.
      for (const path of scan(scanner, root).files) {
        reached.add(path)
        remember(path)
      }
    } catch {
      // A missing root remains a root; the source validator reports absence.
    }
  }
  membershipClosureCache.set(name, { key, reached: new Set(reached), stats })
  return reached
}

async function sourceMembershipContext(project, owned) {
  const base = sourceManifestContext(project || {})
  if (!project?.name) return base
  const referenced = await referencedSourcePaths(project.name).catch(() => [])
  if (!referenced.length) return base
  const roots = referencedRootsFromPaths(referenced, owned)
  const reached = cachedClosureReach(project.name, roots, sourceDir(project.name))
  return { ...base, referencedRoots: [...reached] }
}

/**
 * A project's documents, computed within its declared roots' include closure.
 * The materialized source may carry unrelated checkout files. Initial root
 * discovery belongs to the checkout; the server must not promote those extra
 * files to documents or read their contents on each viewer request.
 */
export async function projectDocumentRoots(name, { project = null } = {}) {
  project ||= await readProject(name)
  if (!project) return []
  const roots = normalizeDocumentRoots(project.documentRoots, project).map(root => root.path)
  if (!roots.length) return []
  const dir = sourceDir(name)
  const key = JSON.stringify([dir, roots])
  return coalesceInflight(documentRootScans, key, async () => {
    if (!await pathExists(dir)) return []
    const files = (await walkDirAsync(dir)).map(full => relative(dir, full).replace(/\\/g, '/'))
    return documentRootsIn(files, file => readSourceScanText(join(dir, file)), { roots })
  })
}

export async function listSourceFiles(name) {
  const dir = sourceDir(name)
  if (!await pathExists(dir)) return []
  const project = await readProject(name)
  const owned = await clientOwnedSourceSet(project)
  const context = await sourceMembershipContext(project, owned)
  return (await walkDirAsync(dir))
    .map(f => relative(dir, f))
    .filter(f => isClientSourcePath(f, context, owned))
}

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function walkDirAsync(dir) {
  const results = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (isIgnoredSourceDir(entry.name)) continue
      results.push(...await walkDirAsync(full))
    } else {
      results.push(full)
    }
  }
  return results
}

function walkDir(dir) {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (isIgnoredSourceDir(entry.name)) continue
      results.push(...walkDir(full))
    } else {
      results.push(full)
    }
  }
  return results
}

/**
 * Get MD5 hashes of all source files. Returns { "path": "hex", ... }
 */
export async function hashSourceFiles(name) {
  const dir = sourceDir(name)
  if (!await pathExists(dir)) return {}
  const project = await readProject(name)
  const owned = await clientOwnedSourceSet(project)
  const context = await sourceMembershipContext(project, owned)
  const hashes = {}
  for (const full of await walkDirAsync(dir)) {
    const rel = relative(dir, full)
    if (!isClientSourcePath(rel, context, owned)) continue
    hashes[rel] = createHash('md5').update(await readFile(full)).digest('hex')
  }
  return hashes
}

async function clientOwnedSourceSet(project) {
  if (!project?.name) return new Set()
  return new Set(await readClientSourceManifest(project.name))
}

// Client-owned means authored source supplied by an external authoring ingress
// (CLI push, daemon watcher, Overleaf sync). Server-generated and server-seeded
// files stay outside this manifest and cannot be explicit client deletions.
function isClientSourcePath(rel, context, owned) {
  if (!isSourceFilePath(rel, context)) return false
  return owned.has(rel)
}

export async function isClientOwnedSourcePath(name, filePath) {
  const project = await readProject(name)
  const owned = await clientOwnedSourceSet(project)
  return !!owned && owned.has(filePath)
}

export async function readClientSourceManifest(name) {
  if (!await readProject(name)) throw new Error(`Project "${name}" not found`)
  return projectFilesDb.read(name)
}

export async function searchProjectContent(query, options = {}) {
  if (!projectFilesDb) throw new Error('Project store is not initialized')
  return projectFilesDb.searchContent(query, options)
}

export async function listDocumentAssociations(project, documents) {
  if (!projectFilesDb) throw new Error('Project store is not initialized')
  return projectFilesDb.documentAssociations(project, documents)
}

export async function checkpointProjectPartWritebackOffloop(payload) {
  if (!projectFilesDb) throw new Error('Project store is not initialized')
  return projectFilesDb.checkpointProjectPart({ payload })
}

export async function updateClientSourceManifest(name, sourceManifest, context = null) {
  const project = await readProject(name)
  if (!project) throw new Error(`Project "${name}" not found`)
  await replaceClientSourceManifestRows(name, normalizeSourceManifest(sourceManifest, context || sourceManifestContext(project)))
}

async function replaceClientSourceManifestRows(name, manifest) {
  await projectFilesDb.replace(name, manifest)
}

async function restoreClientSourceManifestSnapshot(name, snapshotRoot) {
  const snapshot = join(snapshotRoot, 'client-source-manifest.json')
  let manifest = []
  if (await pathExists(snapshot)) {
    manifest = JSON.parse(await readFile(snapshot, 'utf8'))
  } else {
    const legacyProjectJson = join(snapshotRoot, 'project.json')
    if (await pathExists(legacyProjectJson)) {
      const project = JSON.parse(await readFile(legacyProjectJson, 'utf8'))
      if (Array.isArray(project.clientSourceManifest)) {
        manifest = normalizeSourceManifest(project.clientSourceManifest, sourceManifestContext(project))
      }
    }
  }
  await replaceClientSourceManifestRows(name, manifest)
}

/**
 * Write a source file. Returns true if the file was actually changed.
 */
export function writeSourceFile(name, filePath, content) {
  const full = sourceFilePath(name, filePath)
  const parent = dirname(full)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
  // Skip write if content is identical
  if (existsSync(full)) {
    const existing = readFileSync(full)
    const incoming = Buffer.isBuffer(content) ? content : Buffer.from(content)
    if (existing.equals(incoming)) return false
  }
  writeFileSync(full, content)
  return true
}

/**
 * Read a source file. Returns the file content as a string, or null if not found.
 */
export function readSourceFile(name, filePath) {
  const full = sourceFilePath(name, filePath)
  if (!existsSync(full)) return null
  return readFileSync(full, 'utf8')
}

export async function readSourceFileAsync(name, filePath) {
  const full = sourceFilePath(name, filePath)
  if (!await pathExists(full)) return null
  return readFile(full, 'utf8')
}

// The same file as bytes, for a caller that must not decode it. Reading a
// tracked binary as UTF-8 does not mislabel it, it rewrites it: every byte
// that is not valid UTF-8 becomes a three-byte replacement character.
// Measured on 2026-10-30 against a 3,011,384-byte PDF in project source,
// served through the text path: 5,116,755 bytes out, a different SHA-256, and
// a file no reader can open.
export async function readSourceFileBytesAsync(name, filePath) {
  const full = sourceFilePath(name, filePath)
  if (!await pathExists(full)) return null
  return readFile(full)
}

/**
 * Delete a source file. Returns true if the file existed and was removed.
 */
export function deleteSourceFile(name, filePath) {
  const full = sourceFilePath(name, filePath)
  if (!existsSync(full)) return false
  unlinkSync(full)
  return true
}

export async function deleteSourceFileAsync(name, filePath) {
  const full = sourceFilePath(name, filePath)
  if (!await pathExists(full)) return false
  await unlink(full)
  return true
}

export async function writeSourceFileAsync(name, filePath, content) {
  const full = sourceFilePath(name, filePath)
  const parent = dirname(full)
  if (!await pathExists(parent)) await mkdir(parent, { recursive: true })
  if (await pathExists(full)) {
    const existing = await readFile(full)
    const incoming = Buffer.isBuffer(content) ? content : Buffer.from(content)
    if (existing.equals(incoming)) return false
  }
  await writeFile(full, content)
  return true
}

export async function replaceSourceFilesAsync(name, files) {
  const replace = async () => {
    const source = sourceDir(name)
    const transaction = join(projectDir(name), `.source-replace-${randomUUID()}`)
    const replacement = join(transaction, 'source')
    const previous = join(transaction, 'previous')
    await mkdir(replacement, { recursive: true })
    try {
      for (const file of files) {
        const full = resolveContainedPath(replacement, file.path)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, file.content)
      }

      const hadSource = existsSync(source)
      if (hadSource) renameSync(source, previous)
      try {
        renameSync(replacement, source)
      } catch (error) {
        if (hadSource) renameSync(previous, source)
        throw error
      }
    } finally {
      await rm(transaction, { recursive: true, force: true })
    }
  }

  const prior = sourceReplacementLocks.get(name) || Promise.resolve()
  const current = prior.then(replace, replace)
  sourceReplacementLocks.set(name, current)
  try {
    return await current
  } finally {
    if (sourceReplacementLocks.get(name) === current) sourceReplacementLocks.delete(name)
  }
}

export function validateSourceFilePath(name, filePath) {
  sourceFilePath(name, filePath)
}

function sourceFilePath(name, filePath) {
  return resolveContainedPath(sourceDir(name), filePath)
}

export function readBuildLog(name) {
  const logPath = join(projectsDir, name, 'build.log')
  if (!existsSync(logPath)) return null
  return readFileSync(logPath, 'utf8')
}

export async function readBuildLogAsync(name) {
  const logPath = join(projectsDir, name, 'build.log')
  if (!await pathExists(logPath)) return null
  return readFile(logPath, 'utf8')
}

/**
 * When the build log was last written.
 *
 * This is a file observation, not the revision that produced the log. Lifecycle
 * admission precedes diagnostic publication, so a build in progress may still
 * have an older attempt's log. `lastBuild` is also written at build start on
 * the LaTeX path; comparing these timestamps cannot establish provenance.
 */
export async function buildLogModifiedAsync(name) {
  const logPath = join(projectsDir, name, 'build.log')
  try {
    return (await stat(logPath)).mtime.toISOString()
  } catch {
    return null
  }
}

/**
 * Extract pipeline warnings from the build log (non-fatal failures, skipped phases).
 * These are build-runner issues, not LaTeX issues — synctex missing, image patching failed, etc.
 */
export function extractPipelineWarnings(name) {
  const log = readBuildLog(name)
  if (!log) return []
  const warnings = []
  for (const line of log.split('\n')) {
    if (line.includes('(non-fatal)')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    } else if (line.includes('skipping lookup') || line.includes('No synctex.gz found')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    } else if (line.includes('BUILD FAILED')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    } else if (line.includes('pages missing')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    }
  }
  return warnings
}

export async function extractPipelineWarningsAsync(name) {
  const log = await readBuildLogAsync(name)
  if (!log) return []
  const warnings = []
  for (const line of log.split('\n')) {
    if (line.includes('(non-fatal)')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    } else if (line.includes('skipping lookup') || line.includes('No synctex.gz found')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    } else if (line.includes('BUILD FAILED')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    } else if (line.includes('pages missing')) {
      warnings.push(line.replace(/^\[[\d\-T:.Z]+\]\s*/, '').trim())
    }
  }
  return warnings
}

/**
 * The same question as `extractBuildErrors`, asked of a NON-LaTeX build.
 *
 * `latex.log` is produced by latexmk and by nothing else, so for markdown, qmd,
 * html and slides it never exists — and `extractBuildErrors` returned
 * `logMissing: true` on its absence. That is why a failed .qmd build reported
 * `Build failed and left no log — nothing to show. This is a defect: report it.`
 * while its `build.log` sat in the project directory the whole time: the log was
 * written by `withBuildLog`, carried out of the instance by
 * `publishBuildDiagnostics` (which names BOTH files), and then read by nobody.
 * `extractPipelineWarnings` does read `build.log`, but only for LaTeX-pipeline
 * markers, so a `[build] ...` failure line matched nothing there either.
 *
 * `[build] ` is the failure marker rather than a heuristic: `withBuildLog`'s
 * catch, the worker's missing-main path, and the qmd builder's deck-render
 * failure are its only writers, and each writes it because something failed.
 * Everything else in the file is a builder's own progress log, prefixed with
 * its format (`[qmd]`, `[markdown]`).
 *
 * The deck case is the one where the BUILD did not fail: a broken deck must not
 * stop its chapter's edit from publishing, so the build succeeds while an entry
 * here names the deck whose last good render is still being served. An error
 * listed against a successful build is that, and is deliberate.
 */
/**
 * A `[build] ` entry KEEPS ITS CONTINUATION LINES, and that is the whole of
 * this function.
 *
 * `childFailureDetail` reports a render failure as how it ended followed by the
 * renderer's own output — one `addLog` call carrying embedded newlines, so the
 * marker lands on the first line and the rest arrive bare. Filtering the log to
 * lines that START with the marker therefore kept the sentence that promises
 * the output and dropped the output itself. Measured 2026-09-19 on
 * `submission-week1-homework-qtm285:skipper`, whose whole reported reason was:
 *
 *     quarto render failed for week1-homework.qmd: exited with status 1. Its last output was:
 *
 * and nothing after the colon. The line the parser discarded named the cause —
 * a Lua filter the handed-in archive did not carry. The process held the reason
 * and the reader was told there was one, which is the failure-message defect
 * `AGENTS.md` describes, produced here rather than in the message.
 *
 * ONLY AN ENTRY THAT ANNOUNCES OUTPUT ABSORBS ANY, and that restriction is
 * load-bearing rather than cautious. A failure reason may already be followed
 * by lines nobody should read back: `publishBuildDiagnostics` writes a worker
 * failure as its reason plus a JS stack, and the log is deliberately where that
 * stack lives while the error list stays the one-line reason. Taking every
 * unmarked line would have pulled the stack into the message and undone that.
 * The producer marks the difference itself — `childFailureDetail` ends with
 * "Its last output was:" precisely because more is coming — so a trailing colon
 * is the signal, and an entry that is a complete sentence keeps to one line.
 *
 * A line beginning `[tag] ` also closes the entry, so an unrelated later stage
 * is never swallowed into a render's error.
 *
 * THE CAP KEEPS THE END, NOT THE BEGINNING, and getting that backwards defeats
 * the whole function. A renderer says what went wrong last and says hello first
 * — `childFailureDetail` tails its output for exactly that reason. Capping the
 * FIRST n lines filled the window with quarto's per-chunk progress (33 chunks,
 * two lines each) and dropped the pandoc error underneath it, so the reported
 * reason still stopped short of the cause.
 */
const BUILD_LOG_MARKER = /^\[[A-Za-z0-9][A-Za-z0-9-]*\] /
const MAX_CONTINUATION_LINES = 40
const BUILD_LOG_ANSI_PATTERN = /\u001b\[[0-9;?]*[a-zA-Z]/g

/**
 * A quarto warning line, with the document it belongs to.
 *
 * The attributed log writes `[qmd] chapters/foo.qmd: WARN: ...`; logs from
 * before attribution write `[qmd] WARN: ...` (possibly with quarto's own ANSI
 * colour still on). Both are warnings; only the first names a file, and the
 * second must not borrow one. Null for anything that is not a warning line.
 */
export function parseQmdWarnLine(line) {
  if (!String(line || '').startsWith('[qmd] ')) return null
  const clean = String(line).slice('[qmd] '.length).replace(BUILD_LOG_ANSI_PATTERN, '').replace(/\r/g, '').trim()
  const attributed = /^(\S+\.qmd): WARN: ([\s\S]*)$/.exec(clean)
  if (attributed) return { message: `${attributed[1]}: WARN: ${attributed[2]}`.trim(), file: attributed[1], line: null }
  const bare = /^WARN: ([\s\S]*)$/.exec(clean)
  if (bare) return { message: `WARN: ${bare[1]}`.trim(), file: null, line: null }
  const unattributed = /^unattributed \(([^)]*)\): WARN: ([\s\S]*)$/.exec(clean)
  if (unattributed) return { message: `unattributed (${unattributed[1]}): WARN: ${unattributed[2]}`.trim(), file: null, line: null }
  return null
}

async function buildLogErrors(name) {
  const logText = await readTextOrNull(join(projectDir(name), 'build.log'))
  if (logText === null) return { errors: [], warnings: [], logMissing: true }
  const errors = []
  const warnings = []
  let open = null
  for (const line of logText.split('\n')) {
    if (line.startsWith('[build] ')) {
      const message = line.slice('[build] '.length).trim()
      // Only an entry that announces output collects any; see above.
      open = message.endsWith(':') ? { message, tail: [] } : null
      errors.push(open || { message, tail: [] })
      continue
    }
    // A warning is a tagged line like any other: it closes an open error
    // entry rather than being swallowed into it, and it is collected with
    // the document the log attributes it to.
    const warn = parseQmdWarnLine(line)
    if (warn) {
      open = null
      if (warn.message) warnings.push(warn)
      continue
    }
    if (BUILD_LOG_MARKER.test(line)) {
      open = null
      continue
    }
    if (!open) continue
    // A rolling window, so a log that never marks another line costs the last
    // n lines of memory rather than all of them.
    open.tail.push(line)
    if (open.tail.length > MAX_CONTINUATION_LINES) open.tail.shift()
  }
  return {
    errors: errors
      .map((error) => withKnitrLocation({ message: [error.message, ...error.tail].join('\n').trim() }))
      .filter((error) => error.message),
    warnings,
    logMissing: false,
  }
}

// A failed R chunk names where it is: knitr writes
//   Quitting from lines 21-83 [load-libraries] (chapter-telephone-slides.qmd)
// and newer versions
//   Quitting from chapter-normal-approximation-slides.qmd:12-28 [unnamed-chunk-1]
// That is the location the reader wants, so it becomes the error's file and
// line (the range's start) with the end kept beside it, the way a LaTeX
// error's `l.<n>` does. Skip, 2026-10-21 (chat#9648324): "clickable shit,
// like the fucking line ranges".
const KNITR_QUIT_RE = /^Quitting from (?:lines (\d+)-(\d+)(?: \[[^\]]*\])? \(([^)\s]+)\)|(\S+?):(\d+)-(\d+)(?: \[[^\]]*\])?)\s*$/m

export function withKnitrLocation(error) {
  const m = String(error.message || '').match(KNITR_QUIT_RE)
  if (!m) return error
  const [file, start, end] = m[3] ? [m[3], m[1], m[2]] : [m[4], m[5], m[6]]
  return { ...error, file, line: Number(start), lineEnd: Number(end) }
}

// Written only when diagnostic publication cannot remove a previous attempt's
// LaTeX log. Keep the root failure readable even when that file remains on disk.
export const STALE_LATEX_LOG_ERROR_PREFIX = '[build] Could not remove retained latex.log; ignoring it for this attempt: '

/**
 * Extract structured errors and warnings from a LaTeX log file.
 * Returns { errors: [{ message, line?, file? }], warnings: string[] }
 */
// `errors: []` answered two different questions for as long as this function
// existed — "the build was clean" and "there is no log to read" — and callers
// could not tell them apart, so a failed build reported `Clean.`. `logMissing`
// is the discriminator: an empty error list is only good news when it is false.
export async function extractBuildErrors(name, options = {}) {
  const project = await readProject(name)
  if (!project) return { errors: [], warnings: [], logMissing: true }

  const buildLog = await readTextOrNull(join(projectDir(name), 'build.log'))
  if (buildLog?.split('\n').some(line => line.startsWith(STALE_LATEX_LOG_ERROR_PREFIX))) {
    return buildLogErrors(name)
  }

  // latex.log is preserved by build-runner after latexmk runs, and carried out
  // of a failed build's instance by publishBuildDiagnostics.
  //
  // A start-failure produces no latex.log of its own, so the file on disk is
  // the PREVIOUS build's — and a stale one (empty from a success, or old
  // errors from an earlier failure) masks the build.log reason the failing
  // path just wrote. Callers on a path with no live latex output pass
  // `ignoreStaleLatexLog` with the failure's timestamp; a latex.log older than
  // the failure is then skipped in favour of build.log.
  const logPath = join(projectDir(name), 'latex.log')
  if (options.ignoreStaleLatexLog) {
    const cutoff = Number(options.ignoreStaleLatexLog)
    if (Number.isFinite(cutoff)) {
      try {
        const latexStat = await stat(logPath)
        if (latexStat.mtimeMs < cutoff) return buildLogErrors(name)
      } catch {
        return buildLogErrors(name)
      }
    }
  }
  const logText = await readTextOrNull(logPath)
  if (logText === null) return buildLogErrors(name)
  const result = parseLatexErrors(logText)
  result.logMissing = false

  // Enrich errors with source context (±2 lines around the error)
  const srcDir = sourceDir(name)
  const mainFile = defaultTexTarget(project)?.mainFile || null
  for (const err of result.errors) {
    if (!err.line) continue
    const file = err.file || mainFile
    if (!file) continue
    const srcPath = join(srcDir, file)
    const sourceText = await readTextOrNull(srcPath)
    if (sourceText === null) continue
    const srcLines = sourceText.split('\n')
    const start = Math.max(0, err.line - 4)   // 3 lines before (0-indexed: line-1 is the error)
    const end = Math.min(srcLines.length, err.line + 3)  // 3 lines after
    err.context = srcLines.slice(start, end).map((text, i) => ({
      line: start + i + 1,
      text,
    }))
    err.errorLine = err.line  // which line in context is the actual error
  }

  return result
}

/**
 * Parse LaTeX log text into structured errors and warnings.
 */
export function parseLatexErrors(logText) {
  const lines = logText.split('\n')
  const errors = []
  const warnings = []

  // Track current file from LaTeX's parenthesis-based file stack.
  // Every ( pushes (filename or null), every ) pops — must stay balanced.
  const fileStack = []  // stack of filenames (or null for non-file parens)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    for (let ci = 0; ci < line.length; ci++) {
      if (line[ci] === '(') {
        const rest = line.slice(ci + 1)
        const fileMatch = rest.match(/^([^\s()]+\.tex)\b/)
        if (fileMatch) {
          fileStack.push(fileMatch[1].replace(/^\.\//, ''))
        } else {
          fileStack.push(null)  // non-file paren — still push to keep stack balanced
        }
      } else if (line[ci] === ')' && fileStack.length > 0) {
        fileStack.pop()
      }
    }

    // Current file = nearest .tex file on the stack
    const currentFile = fileStack.findLast(f => f !== null) ?? null

    // LaTeX errors start with !
    if (line.startsWith('!')) {
      let msg = line
      let errorLine = null
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        if (lines[j].startsWith('!') || lines[j] === '') break
        msg += '\n' + lines[j]
        // Parse "l.NNN" line reference
        const lMatch = lines[j].match(/^l\.(\d+)\s/)
        if (lMatch) errorLine = parseInt(lMatch[1])
      }
      errors.push({ message: msg, line: errorLine, file: currentFile })
    }

    // Undefined control sequence (sometimes not prefixed with !)
    if (line.includes('Undefined control sequence') && !line.startsWith('!')) {
      // Next line often has l.NNN
      let errorLine = null
      if (i + 1 < lines.length) {
        const lMatch = lines[i + 1].match(/^l\.(\d+)\s/)
        if (lMatch) errorLine = parseInt(lMatch[1])
      }
      errors.push({ message: line.trim(), line: errorLine, file: currentFile })
    }

    // LaTeX warnings (reference/citation only — skip noise)
    // LaTeX hard-wraps at column 80, often mid-word (e.g. "line 1\n25.").
    // Collect continuation lines until a period or blank line, joining without
    // a space when the previous chunk ended mid-token (no trailing space/period).
    if (line.includes('LaTeX Warning:') || /^Package \S+ Warning:/.test(line)) {
      if (/(Reference|references|Citation|citations|undefined|Label\(s\) may have changed|Biber|BibTeX)/i.test(line)) {
        let msg = line
        for (let j = i + 1; j < lines.length; j++) {
          const cont = lines[j]
          if (cont === '' || cont.startsWith('!') || cont.includes('Warning:')) break
          if (/^\([^)]+\)\s+/.test(cont)) {
            msg += '\n' + cont.trimEnd()
            continue
          }
          if (msg.endsWith(' ') || cont.startsWith(' ')) {
            msg += cont.trimStart()
          } else {
            msg += cont.trim()
          }
        }
        msg = msg.trim()
        // Parse into structured warning: { message, line, file }
        const lineMatch = msg.match(/on input line (\d+)/)
        const warnLine = lineMatch ? parseInt(lineMatch[1]) : null
        warnings.push({ message: msg, line: warnLine, file: currentFile })
      }
    }
  }

  // Filter out false positives from draft mode
  const filteredErrors = errors.filter(e =>
    !e.message.includes('Cannot determine size of graphic')
  )

  return { errors: filteredErrors, warnings }
}
