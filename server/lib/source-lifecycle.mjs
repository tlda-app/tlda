import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync as defaultReadFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createSourceGitStore } from './source-git-store.mjs'

/**
 * The two revisions build relevance diffs against: the previously admitted
 * revision (this build's own change set) and the last revision that actually
 * built (the scope carry). Pure over lifecycle rows in acceptSeq order, as
 * `listRevisionLifecycles` returns them.
 *
 * The server resolves these from its own journal and sends them in the build
 * job, because the executor worker cannot read that journal: operations.json
 * is a server-side sidecar beside the revision git, never synced to the
 * executor workspace, so a worker-side lookup always finds nothing built and
 * scopes every established build from the whole-tree manifest (measured
 * 2026-10-01: qtm285-book one-deck edits rendering all 50 units).
 *
 * `scopeHeadsFromJob` present (even nulls) is authoritative: nulls mean a
 * genuine first build. Absent means a pre-rollout server, and the rows are
 * read locally as before — with `blind` true when they hold no last-built
 * revision AND no row for this revision at all. The server admits (writes
 * the row) before any worker runs, so a missing self row proves the journal
 * is absent rather than young, and the caller must say so loudly instead of
 * silently widening an established project to first-build scope.
 */
export function resolveScopeHeads(scopeHeadsFromJob, lifecycles, sourceRevision, acceptSeq) {
  if (scopeHeadsFromJob) {
    return {
      publishedHead: scopeHeadsFromJob.publishedHead ?? null,
      scopeHead: scopeHeadsFromJob.scopeHead ?? null,
      successfulBuildHead: scopeHeadsFromJob.successfulBuildHead ?? null,
      blind: false,
    }
  }
  const rows = lifecycles || []
  const prior = rows
    .filter(row => (row.acceptSeq ?? 0) < (acceptSeq ?? Number.MAX_SAFE_INTEGER))
    .filter(row => row.sourceRevision && row.sourceRevision !== sourceRevision)
  const publishedHead = prior.at(-1)?.sourceRevision || null
  const scope = prior.filter(row => ['built', 'partial', 'not_required'].includes(row.build?.state)).at(-1)
  const scopeHead = scope?.sourceRevision || null
  // Source-only publications keep the previous render. They cannot turn a
  // partial/failed render into proof that identical source needs no work.
  // Derive this from existing dispositions; never store another status.
  const rendered = prior.filter(row => ['built', 'partial', 'build_failed'].includes(row.build?.state)).at(-1)
  const successfulBuildHead = rendered?.build.state === 'built' && rendered.build.result?.ok !== false
    ? rendered.sourceRevision : null
  const blind = !scopeHead && !rows.some(row => row.sourceRevision === sourceRevision)
  return { publishedHead, scopeHead, successfulBuildHead, blind }
}

export { projectRevisionStatus } from './project-revision-status.mjs'

function initBare(gitDir) {
  return new Promise((resolve, reject) => {
    mkdirSync(gitDir, { recursive: true })
    const child = spawn('git', ['init', '--bare', '--quiet', gitDir], { stdio: ['ignore', 'ignore', 'pipe'] })
    const stderr = []
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', code => code === 0
      ? resolve()
      : reject(new Error(`git init failed: ${Buffer.concat(stderr).toString('utf8').trim()}`)))
  })
}

function syncFile(path) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// The parsed journal of each operations.json, keyed by the file's identity.
// Every write is an atomic rename, which gives the file a new inode, so a
// write by this process or any other changes the key and the next read parses
// the new bytes. Reading and parsing on every call was a synchronous main-
// thread cost proportional to the file: 1.6 s of a 2.2 s server stall on
// testing (2026-12-01), on an 8.1 MB journal.
const journalCache = new Map()

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function fileIdentity(path) {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const pending = `${path}.pending-${process.pid}-${randomUUID()}`
  writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`)
  syncFile(pending)
  renameSync(pending, path)
  syncFile(dirname(path))
  // The writer hands rows of `value` back to its caller, so the cache does not
  // keep it; the next read parses what was written.
  journalCache.delete(path)
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]))
  }
  return value
}

export function createSourceLifecycleStore({ root, project = 'project', readFileSync = defaultReadFileSync }) {
  const gitDir = join(root, 'git')
  const operationsPath = join(root, 'operations.json')
  let gitPromise = null

  async function gitRepository() {
    if (!gitPromise) {
      gitPromise = (async () => {
        if (!existsSync(join(gitDir, 'HEAD'))) await initBare(gitDir)
        return createSourceGitStore({ gitDir })
      })()
    }
    return gitPromise
  }

  // The parsed journal as it is on disk now, frozen and shared by every
  // reader. Writers take `journal()`, a private copy. Readers are handed the
  // frozen rows themselves: copying them cost more than parsing (10.4 MB of
  // rows across testing's 246 projects, 369 ms of a 413 ms sweep).
  function currentJournal() {
    const identity = fileIdentity(operationsPath)
    if (!identity) {
      journalCache.delete(operationsPath)
      return null
    }
    const cached = journalCache.get(operationsPath)
    if (cached?.identity === identity) return cached.value
    const value = deepFreeze(JSON.parse(readFileSync(operationsPath, 'utf8')))
    journalCache.set(operationsPath, { identity, value })
    return value
  }

  function journal() {
    const current = currentJournal()
    if (!current) return { version: 1, revisionLifecycle: {} }
    const value = structuredClone(current)
    return { ...value, version: 1, revisionLifecycle: value.revisionLifecycle || {} }
  }

  return {
    gitRepository,
    async isAncestor(ancestor, descendant) {
      return (await gitRepository()).isAncestor(ancestor, descendant)
    },
    async readRevision(id) {
      if (!id) return null
      try {
        const files = await (await gitRepository()).readManifest(id)
        return { id, manifest: files.map(file => file.path), files }
      } catch {
        return null
      }
    },
    async readRevisionFile(id, path) {
      if (!id) return null
      try { return await (await gitRepository()).readRevisionFile(id, path) } catch { return null }
    },
    /**
     * Many blobs from one revision, in one spawn. The store has always had
     * this; the lifecycle did not expose it, so every caller that held a
     * lifecycle rather than a store paid a subprocess per file.
     *
     * Measured on testing 2026-09-12, building the same 1.5MB of source:
     * 49 files took 434ms and 800 files took 6755ms. Same bytes, 15.6x apart
     * -- the cost is the file COUNT, at ~8.5ms of subprocess per file, and a
     * whole-book project is a large file count on every edit.
     *
     * Returns a Map of path -> Buffer, with null for a path the tree does not
     * hold. Absence is an ordinary answer here, as it is in the store.
     */
    async readRevisionFiles(id, paths) {
      if (!id) return new Map()
      try { return await (await gitRepository()).readRevisionFiles(id, paths) } catch { return new Map() }
    },
    async readCurrentFile(path) {
      const git = await gitRepository()
      const head = await git.head(project)
      if (!head) return null
      const content = await git.readRevisionFile(head, path)
      return content == null ? null : { path, content, sourceRevision: head }
    },
    listRevisionLifecycles(name = project) {
      return Object.values(currentJournal()?.revisionLifecycle || {})
        .filter(lifecycle => lifecycle?.project === name)
        .sort((a, b) => (a.acceptSeq ?? 0) - (b.acceptSeq ?? 0))
    },
    /**
     * The live compile roots of one revision, snapshotted.
     *
     * WHY A SNAPSHOT AND NOT A LOOKUP. The roots a build compiles must be the
     * ones declared when the revision was submitted. Current declaration state
     * is mutable — `documentRoots` is refreshed from the server's record on
     * every push (`bin/fleet-daemon.mjs`: *"The server's record is the one
     * fact"*) — so reading it at build time would let a later edit reach back
     * and change what an already-admitted revision compiles.
     *
     * FIRST WRITER WINS, like the row itself. A second, conflicting snapshot
     * for a revision already known is refused rather than applied: the
     * revision was formed against one declaration and that is the one it keeps.
     *
     * Absent is absent. There is no fallback to every declared root — a
     * revision with no live roots recorded compiles nothing, which is the
     * honest reading of "no root was declared live" and keeps a missing
     * snapshot from silently meaning "build the whole book".
     */
    recordRevisionLiveRoots(name, sourceRevision, liveRoots) {
      // Throws rather than returning null. A snapshot that did not record
      // while admission reported success is the silent-success shape this
      // whole effort exists to remove.
      if (!sourceRevision) throw new Error(`${name}: a live-root snapshot requires a source revision`)
      if (!Array.isArray(liveRoots)) {
        throw new Error(`${name}: live roots for ${sourceRevision.slice(0, 12)} must be an array, got ${typeof liveRoots}`)
      }
      const normalize = roots => [...new Set(roots.map(root => {
        if (typeof root !== 'string' || !root.trim()) throw new Error(`${name}: live root entries must be non-empty strings`)
        return root.replace(/\\/g, '/').replace(/^\.?\/+/, '')
      }))].sort()
      const incoming = normalize(liveRoots)
      const value = journal()
      const existing = value.revisionLifecycle[sourceRevision]
      if (!existing) {
        throw new Error(`${name}: cannot snapshot live roots for ${sourceRevision.slice(0, 12)}, which has no lifecycle row`)
      }
      // IMMUTABLE. An identical retry is fine — the daemon re-proposes standing
      // refs, so the same snapshot arrives more than once. A DIFFERENT set for
      // a revision already known is refused loudly: the revision was formed
      // against one declaration and that is the one it keeps, and accepting the
      // second would change what an admitted revision compiles.
      if (Array.isArray(existing.liveRoots)) {
        const held = normalize(existing.liveRoots)
        if (held.join('\n') === incoming.join('\n')) return existing
        throw new Error(
          `${name}: ${sourceRevision.slice(0, 12)} already recorded live roots [${held.join(', ')}]`
          + ` and cannot be re-snapshotted as [${incoming.join(', ')}]`,
        )
      }
      value.revisionLifecycle[sourceRevision] = {
        ...existing,
        liveRoots: incoming,
        updatedAt: new Date().toISOString(),
      }
      atomicJson(operationsPath, value)
      return value.revisionLifecycle[sourceRevision]
    },
    recordRevisionAdmission(name, sourceRevision, acceptSeq, actor = null) {
      const value = journal()
      const existing = value.revisionLifecycle[sourceRevision]
      // The actor arrives at publish, which runs after admission: an admit-time
      // row exists without one, and the publish-time call fills it in. Duplicate
      // admission preserves the attempt; a newer submission starts another.
      // A row with neither actor field predates recording.
      if (existing && acceptSeq > existing.acceptSeq) {
        // A terminal queue row can be re-admitted with a new submission id.
        // Keep revision metadata, but do not let the previous attempt's failure
        // make errors --wait return while this attempt is queued or running.
        const updatedAt = new Date().toISOString()
        const revision = { ...existing }
        delete revision.version
        value.revisionLifecycle[sourceRevision] = {
          ...revision,
          acceptSeq,
          build: { state: 'pending', result: null, updatedAt },
          updatedAt,
        }
        atomicJson(operationsPath, value)
        return value.revisionLifecycle[sourceRevision]
      }
      if (existing) {
        if (actor && existing.actor == null && existing.actorUnknown == null) {
          const updatedAt = new Date().toISOString()
          value.revisionLifecycle[sourceRevision] = {
            ...existing,
            actor: actor.actor ?? null,
            actorDaemon: actor.actorDaemon ?? null,
            actorUnknown: actor.actorUnknown ?? null,
            updatedAt,
          }
          atomicJson(operationsPath, value)
          return value.revisionLifecycle[sourceRevision]
        }
        return existing
      }
      const updatedAt = new Date().toISOString()
      value.revisionLifecycle[sourceRevision] = {
        project: name,
        sourceRevision,
        acceptSeq,
        actor: actor?.actor ?? null,
        actorDaemon: actor?.actorDaemon ?? null,
        actorUnknown: actor?.actorUnknown ?? null,
        build: { state: 'pending', result: null, updatedAt },
        updatedAt,
      }
      atomicJson(operationsPath, value)
      return value.revisionLifecycle[sourceRevision]
    },
    recordRevisionPhase(name, sourceRevision, phase, state, result = null) {
      // `promotion` records that this revision was published to THIS box and
      // from where. `projectRevisionStatus` reads only build and version, so a
      // promotion phase cannot change any project's reported status; it exists
      // so "when was this last published" has an answer, which it did not.
      //
      // `publish` is the same idea for the class site, and it records FAILURES
      // as well as successes. Without it a publish that ran and died is
      // indistinguishable from one nobody ran, so the mark beside a chapter
      // cannot tell "not published yet" from "publishing this broke" — and a
      // system that cannot say what it did reads exactly like one that did
      // nothing, which is the defect class that hid three separate things this
      // week.
      if (!['build', 'version', 'mirror', 'promotion', 'publish'].includes(phase)) throw new Error(`Invalid source revision phase: ${phase}`)
      const value = journal()
      const lifecycle = value.revisionLifecycle[sourceRevision]
      if (!lifecycle || lifecycle.project !== name) throw new Error(`Source revision ${sourceRevision} is not recorded for ${name}`)
      const updatedAt = new Date().toISOString()
      value.revisionLifecycle[sourceRevision] = {
        ...lifecycle,
        [phase]: { state, result: stableValue(result), updatedAt },
        updatedAt,
      }
      atomicJson(operationsPath, value)
      return value.revisionLifecycle[sourceRevision]
    },
  }
}
