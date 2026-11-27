// `POST /api/projects/:name/rename {newName}`: a project rename, in phases.
//
//   0. Refuse before anything changes: a name that is taken or reserved, the
//      configured primary book, a build queued or running, a linked checkout
//      whose daemon is offline or does not have the rename RPC.
//   1. The server (S3 + S4), under both names' project-store locks (sorted),
//      the publication serialization and the build admissions, with the
//      source room closed: the directory moves (the commit point), then the
//      records, refs, rows and cross-references that name the project.
//   2. Each linked checkout's daemon renames it (D2).
//   3. Open clients are told: `project-renamed {from, to}`.
//
// Running the same request again finishes a rename that stopped: phase 1 is
// recognised as done from the moved directory, and each daemon's rename does
// only what is left. A stop between phase 1 and phase 2 leaves old-name
// requests answered "renamed to <new>" (S2) and the checkout's saves refused
// naming the new name (D3) until the re-run.
import { join, basename, dirname } from 'node:path'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { renameServerProject, serverRenameState } from './project-rename.mjs'
import {
  renameBuildSubmissions, renameClassroomDocKeys,
  renameProjectCrossReferences, renameServerBindings,
} from './project-rename-references.mjs'

export const RENAME_PHASES = ['phase-0', 'phase-1', 'phase-2', 'phase-3']

const UNKNOWN_OP = /unknown op: project-source-rename-name/

function writeJson(path, value) {
  const pending = `${path}.rename-${process.pid}-${Date.now()}`
  writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(pending, path)
}

/**
 * @param projectsDir, storeRoot     where projects and retained builds live
 * @param bindingsFor(name)          the server registry's bindings for a name: [{ bindingId, daemonKey }]
 * @param daemonVersion(daemonKey)   the connected daemon's hello version, or null when offline
 * @param sendDaemon(daemonKey, op, params)  one RPC to one daemon
 * @param readRegistry(), writeRegistry(value)   server-source-bindings.json
 * @param primaryBook()              the configured primaryBook, or null
 * @param activeBuilds(name)         submissions pending or running for a name
 * @param withLocks(from, to, fn)    phase 1's locks and the closed source room
 * @param databases()                { queue, classroom } handles (either may be null)
 * @param renameFleet(from, to)     fleet.db's and doc-history.db's rows, through the fleet worker
 * @param renameProjectFiles(from, to)  project_files, through its worker
 * @param renameSourceRoom(dir, from, to)  the source room's checkout, through the daemon rename
 * @param listProjects()             every project record
 * @param emit(event, payload)       to open clients
 * @param afterStep(name)            test hook
 */
export function createProjectRenameOperation(deps) {
  const { projectsDir, storeRoot = projectsDir, bindingsFor, daemonVersion, sendDaemon, readRegistry, writeRegistry,
    primaryBook, activeBuilds, withLocks, databases, renameFleet, renameProjectFiles, renameSourceRoom, listProjects, emit, afterStep = () => {} } = deps

  // An error says whether running the same rename again finishes it: true
  // once the server has moved (anything after phase 0, or a re-run that found
  // it moved); false for a refusal that changed nothing.
  return async function renameProject({ from, to }) {
    let resumable = false
    try { return await run({ from, to }, moved => { resumable = moved }) } catch (error) {
      throw Object.assign(error, { resumable: error.phase === 'phase-2' || resumable })
    }
  }

  async function run({ from, to }, noteMoved) {
    const report = { from, to, phases: [] }
    const done = (phase, detail) => { report.phases.push({ phase, ...detail }); afterStep(phase) }

    // ---- phase 0 --------------------------------------------------------
    const begun = serverRenameState({ projectsDir, from, to })
    noteMoved(begun.state === 'moved')
    const bindings = [...bindingsFor(from), ...bindingsFor(to)]
      .filter((binding, index, all) => all.findIndex(other => other.bindingId === binding.bindingId) === index)
    const checkouts = []
    if (begun.state === 'start') {
      if (primaryBook() === from) throw new Error(`${from} → ${to} refused, nothing changed: ${from} is the server's primaryBook (server.yaml primaryBook); rename it there first`)
      const builds = activeBuilds(from)
      if (builds.length) throw new Error(`${from} → ${to} refused, nothing changed: ${builds.length} build${builds.length === 1 ? ' is' : 's are'} queued or running for ${from} (${builds.map(row => `${row.revision.slice(0, 9)} ${row.state}`).join(', ')}); rename once they finish`)
    }
    for (const binding of bindings) {
      const version = daemonVersion(binding.daemonKey)
      if (version === null) throw new Error(`${from} → ${to} refused${begun.state === 'start' ? ', nothing changed' : ''}: the checkout ${binding.bindingId} is linked on ${binding.daemonKey}, which is not connected`)
      // The rename RPC with no arguments refuses before doing anything; a
      // daemon without it answers that it does not know the operation.
      const probe = await sendDaemon(binding.daemonKey, 'project-source-rename-name', {}).then(() => null, error => error)
      if (probe && UNKNOWN_OP.test(probe.message)) {
        throw new Error(`${from} → ${to} refused${begun.state === 'start' ? ', nothing changed' : ''}: the daemon ${binding.daemonKey} (version ${version}) has no project rename; it is linked to checkout ${binding.bindingId}`)
      }
      const where = await sendDaemon(binding.daemonKey, 'project-source-directory', { project: from })
        .catch(() => sendDaemon(binding.daemonKey, 'project-source-directory', { project: to }))
      checkouts.push({ ...binding, sourceDir: where.sourceDir, bindingId: where.bindingId })
    }
    done('phase-0', { state: begun.state, checkouts: checkouts.map(({ daemonKey, bindingId, sourceDir }) => ({ daemonKey, bindingId, sourceDir })) })

    // ---- phase 1 --------------------------------------------------------
    // From here on, a stop leaves a rename that the same request finishes.
    noteMoved(true)
    await withLocks(from, to, async () => {
      const server = await renameServerProject({ projectsDir, storeRoot, from, to })
      const dir = join(projectsDir, to)
      // A book item's document roots name its file, whose stem is the name
      // (D5 renames the file; the server's record follows it).
      if (checkouts.some(checkout => basename(dirname(checkout.sourceDir)) === '_projects' && [from, to].includes(basename(checkout.sourceDir)))) {
        const path = join(dir, 'project.json')
        const record = JSON.parse(readFileSync(path, 'utf8'))
        const follow = value => typeof value === 'string' && basename(value) === `${from}.qmd` ? join(dirname(value), `${to}.qmd`).replace(/^\.\//, '') : value
        const roots = Array.isArray(record.documentRoots) ? record.documentRoots.map(root => typeof root === 'string' ? follow(root) : root && { ...root, path: follow(root.path) }) : record.documentRoots
        const next = { ...record, documentRoots: roots, ...(record.mainFile ? { mainFile: follow(record.mainFile) } : {}) }
        if (JSON.stringify(next) !== JSON.stringify(record)) writeJson(path, next)
      }
      const room = existsSync(join(dir, '.source-room', 'git-bindings.json')) ? await renameSourceRoom(dir, from, to) : null
      const rows = { projectFiles: await renameProjectFiles(from, to) }
      const dbs = databases()
      if (dbs.queue) rows.buildSubmissions = renameBuildSubmissions(dbs.queue, from, to)
      if (dbs.classroom) rows.classroom = renameClassroomDocKeys(dbs.classroom, from, to)
      Object.assign(rows, await renameFleet(from, to))
      const pointing = renameProjectCrossReferences(await listProjects(), from, to)
      for (const record of pointing) writeJson(join(projectsDir, record.name, 'project.json'), record)
      const registry = readRegistry()
      const nextRegistry = renameServerBindings(registry, from, to)
      if (nextRegistry !== registry) writeRegistry(nextRegistry)
      done('phase-1', { steps: server.steps, sourceRoom: room?.steps || null, rows, crossReferences: pointing.map(record => record.name) })
    })

    // ---- phase 2 --------------------------------------------------------
    const followed = []
    for (const checkout of checkouts) {
      try {
        const result = await sendDaemon(checkout.daemonKey, 'project-source-rename-name', { project: from, newName: to, expectedSourceDir: checkout.sourceDir, bindingId: checkout.bindingId })
        followed.push({ daemonKey: checkout.daemonKey, bindingId: checkout.bindingId, sourceDir: result.sourceDir })
      } catch (error) {
        throw Object.assign(new Error(`${from} → ${to}: the server has renamed ${from} to ${to}, but the daemon ${checkout.daemonKey} has not followed for checkout ${checkout.bindingId} at ${checkout.sourceDir}: ${error.message}. The same rename, run again, finishes it.`), { phase: 'phase-2', report })
      }
    }
    done('phase-2', { followed })

    // ---- phase 3 --------------------------------------------------------
    emit('project-renamed', { from, to })
    done('phase-3', {})
    return report
  }
}
