// Phase 1 of a project rename: the server's own state moves from the old name
// to the new one. The caller holds both names' project-store locks, the
// publication serialization and the build admissions, with the source room
// closed and the room disposed (S5's route).
//
// The directory rename is the commit point. Before it, nothing has changed;
// after it, the project is the new name and every later step completes it.
// No journal: every step reads the world first and does only what is not yet
// done, so a re-run after a stop at any step converges on the same end state,
// and a state that is neither "not started" nor "the directory has moved"
// is refused, naming what was observed.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { encodeRefComponent } from './source-git-store.mjs'
import { formerNamesAfterRename, resolveFromProjects } from './project-former-names.mjs'
import { slug } from './build-artifacts.mjs'

const execFile = promisify(execFileCb)
const NAME = /^[a-z0-9][a-z0-9-]*$/
export const SERVER_RENAME_STEPS = ['move-directory', 'project-json', 'lifecycle-refs', 'lifecycle-records', 'source-room', 'build-artifacts']

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
function writeJson(path, value) {
  const pending = `${path}.rename-${process.pid}-${Date.now()}`
  writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(pending, path)
}

/**
 * Where a rename of `from` to `to` stands in `projectsDir`, changing nothing:
 * 'start' (not begun), 'moved' (the commit point is past), or a refusal.
 */
export function serverRenameState({ projectsDir, from, to }) {
  if (!from || !to || from === to) throw new Error(`rename needs two different names (got "${from}" and "${to}")`)
  if (!NAME.test(to)) throw new Error(`"${to}" is not a project name: it must match ${NAME}`)
  const read = name => { try { return readJson(join(projectsDir, name, 'project.json')) } catch { return null } }
  const [old, next] = [read(from), read(to)]
  const nextDirExists = existsSync(join(projectsDir, to))
  if (old && !nextDirExists) {
    if (old.name !== from) throw new Error(`${from} → ${to} refused, nothing changed: ${join(projectsDir, from, 'project.json')} names "${old.name}"`)
    const projects = readdirSync(projectsDir).map(name => read(name)).filter(Boolean)
    const holder = resolveFromProjects(projects.filter(project => project.name !== from), to)
    if (holder?.former) throw new Error(`${from} → ${to} refused, nothing changed: "${to}" is a former name of project "${holder.current}", and its links lead there`)
    return { state: 'start', project: old }
  }
  // Past the commit point: the directory carries the new name, and its record
  // is either not yet rewritten (it still says `from`) or already says `to`
  // with `from` among its former names.
  if (!old && next && (next.name === from || (next.name === to && next.formerNames?.includes(from)))) {
    return { state: 'moved', project: next }
  }
  throw new Error(`${from} → ${to} refused, nothing changed: ${from} is ${old ? 'a project' : 'not a project'} and ${to} ${nextDirExists ? `exists${next ? ` (its project.json names "${next.name}"${next.formerNames?.length ? `, former names ${next.formerNames.join(', ')}` : ''})` : ' without a project.json'}` : 'does not exist'}`)
}

/**
 * @param projectsDir   the projects directory
 * @param storeRoot     the build artifact store root (defaults to projectsDir)
 * @param afterStep     test hook, called with each step's name once it is done
 */
export async function renameServerProject({ projectsDir, from, to, storeRoot = projectsDir, afterStep = () => {} }) {
  const report = []
  const done = (step, action) => { report.push({ step, action }); afterStep(step) }
  const begun = serverRenameState({ projectsDir, from, to })
  const dir = join(projectsDir, to)

  // 1. The commit point.
  if (begun.state === 'start') { renameSync(join(projectsDir, from), dir); done('move-directory', 'moved') }
  else done('move-directory', 'already')

  // 2. The record carries the new name, and the old one as a former name.
  const recordPath = join(dir, 'project.json')
  const record = readJson(recordPath)
  if (record.name === from) { writeJson(recordPath, { ...record, name: to, formerNames: formerNamesAfterRename(record, to) }); done('project-json', 'rewritten') }
  else done('project-json', 'already')

  // 3. The lifecycle git's per-project refs: refs/tlda/<kind>/<enc(name)>, of
  //    every kind, in one transaction. (`applied` refs are keyed by binding
  //    ids, which are never a bare project name, and stay.)
  const gitDir = join(dir, '.source-lifecycle', 'git')
  if (existsSync(join(gitDir, 'HEAD'))) {
    const git = args => execFile('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout)
    const [oldPart, newPart] = [encodeRefComponent(from), encodeRefComponent(to)]
    const refs = (await git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tlda/'])).trim().split('\n').filter(Boolean)
      .map(line => line.split(' ')).map(([ref, sha]) => ({ ref, sha, parts: ref.split('/') }))
    const shaOf = new Map(refs.map(({ ref, sha }) => [ref, sha]))
    const moves = refs.filter(({ parts }) => parts.length === 4 && parts[3] === oldPart)
      .map(({ ref, sha, parts }) => ({ oldRef: ref, sha, newRef: `refs/tlda/${parts[2]}/${newPart}` }))
    for (const move of moves) {
      const existing = shaOf.get(move.newRef)
      if (existing && existing !== move.sha) throw new Error(`${from} → ${to} stopped at the lifecycle refs: ${move.newRef} is at ${existing} while ${move.oldRef} is at ${move.sha}; the directory is already ${dir}`)
    }
    if (moves.length) {
      const input = moves.flatMap(({ oldRef, newRef, sha }) => [
        ...(shaOf.get(newRef) ? [] : [`create ${newRef} ${sha}`]),
        `delete ${oldRef} ${sha}`,
      ]).join('\n') + '\n'
      await new Promise((resolve, reject) => {
        const child = execFileCb('git', ['--git-dir', gitDir, 'update-ref', '--stdin'], (error, _out, stderr) => error ? reject(new Error(`${from} → ${to}: the lifecycle ref transaction failed: ${stderr || error.message}`)) : resolve())
        child.stdin.end(input)
      })
      done('lifecycle-refs', `moved ${moves.length}`)
    } else done('lifecycle-refs', 'already')
  } else done('lifecycle-refs', 'none')

  // 4. Records that name the project and refuse a mismatch: the lifecycle
  //    journal's revision entries, and each source transaction's recovery.
  let rewritten = 0
  const operations = join(dir, '.source-lifecycle', 'operations.json')
  if (existsSync(operations)) {
    const value = readJson(operations)
    const entries = Object.entries(value.revisionLifecycle || {})
    if (entries.some(([, entry]) => entry?.project === from)) {
      writeJson(operations, { ...value, revisionLifecycle: Object.fromEntries(entries.map(([key, entry]) => [key, entry?.project === from ? { ...entry, project: to } : entry])) })
      rewritten++
    }
  }
  const transactions = join(dir, '.source-transactions')
  if (existsSync(transactions)) {
    for (const entry of readdirSync(transactions)) {
      const path = join(transactions, entry, 'recovery.json')
      if (!existsSync(path)) continue
      const value = readJson(path)
      if (value.project === from) { writeJson(path, { ...value, project: to }); rewritten++ }
    }
  }
  done('lifecycle-records', rewritten ? `rewritten ${rewritten}` : 'already')

  // 5. The source room's working checkout is bound by absolute path; the
  //    binding follows the directory. Its refs and branch are renamed by the
  //    caller through the same daemon rename a checkout uses (S5).
  const roomBindings = join(dir, '.source-room', 'git-bindings.json')
  if (existsSync(roomBindings)) {
    const bindings = readJson(roomBindings)
    const oldDir = join(projectsDir, from)
    let moved = 0
    const next = Object.fromEntries(Object.entries(bindings).map(([key, value]) => {
      const at = typeof value === 'string' ? value : value?.sourceDir
      const rel = at ? relative(oldDir, at) : null
      if (rel === null || rel.startsWith('..') || isAbsolute(rel)) return [key, value]
      moved++
      const sourceDir = rel ? join(dir, rel) : dir
      return [key, typeof value === 'string' ? sourceDir : { ...value, sourceDir }]
    }))
    if (moved) { writeJson(roomBindings, next); done('source-room', `rebound ${moved}`) }
    else done('source-room', 'already')
  } else done('source-room', 'none')

  // 6. Retained builds keep their identity: the store directory moves with the
  //    name, and each build's provenance names the new project (and, for a
  //    book item's work branch, the new branch).
  const store = join(storeRoot, '.build-artifacts')
  const [oldStore, newStore] = [join(store, slug(from)), join(store, slug(to))]
  if (existsSync(oldStore) && existsSync(newStore)) throw new Error(`${from} → ${to} stopped at the build artifacts: both ${oldStore} and ${newStore} exist; the directory is already ${dir}`)
  if (existsSync(oldStore)) renameSync(oldStore, newStore)
  let provenance = 0
  if (existsSync(newStore)) {
    const walk = at => readdirSync(at, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(at, entry.name)) : entry.name === 'provenance.json' ? [join(at, entry.name)] : [])
    for (const path of walk(newStore)) {
      const value = readJson(path)
      const branch = value.branch === `tlda/${from}` ? `tlda/${to}` : value.branch
      if (value.project === from || branch !== value.branch) { writeJson(path, { ...value, project: to, branch }); provenance++ }
    }
    const oldBranch = join(newStore, slug(`tlda/${from}`)), newBranch = join(newStore, slug(`tlda/${to}`))
    if (existsSync(oldBranch) && !existsSync(newBranch)) renameSync(oldBranch, newBranch)
  }
  done('build-artifacts', provenance || existsSync(newStore) ? `provenance ${provenance}` : 'none')
  return { renamed: true, from, to, dir, steps: report }
}
