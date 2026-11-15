// Observation for the existing reclaimer's explicit staging mode. No stored
// ownership registry: use the executor, live queue, and OS process groups.
import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const STAGING_MIN_AGE_MS = 6 * 60 * 60 * 1000
const inside = (parent, path) => path === parent || path.startsWith(parent + sep)

// Throw on incomplete observation. Treating an unreadable subtree as empty
// would make the oldest visible file permission to remove unknown newer work.
export function inspectStagingTree(path) {
  const first = lstatSync(path)
  if (!first.isDirectory() || first.isSymbolicLink()) throw new Error(`${path}: not a real directory`)
  let newest = 0
  let bytes = 0
  function walk(at) {
    const st = lstatSync(at)
    if (st.uid !== process.getuid()) throw new Error(`${at}: owned by another user; ownership scan cannot certify it`)
    newest = Math.max(newest, st.mtimeMs, st.ctimeMs, st.birthtimeMs)
    if (st.isDirectory()) for (const name of readdirSync(at)) walk(join(at, name))
    else if (!st.isSymbolicLink()) bytes += st.size
  }
  walk(path)
  return { bytes, newest, dev: first.dev, ino: first.ino }
}

export async function observeStagingOwners({ executorRoot, executorUrl, serverUrl }) {
  const url = new URL(executorUrl)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('staging ownership requires the local executor: OS observations cannot certify another machine')
  }
  const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`executor ownership observation failed: HTTP ${response.status}`)
  const health = await response.json()
  if (!health.ok || !Number.isSafeInteger(health.pid) || health.pid <= 0 || !Array.isArray(health.jobs)) {
    throw new Error('executor health does not report its PID and live jobs; no staging can be reclaimed')
  }
  if (realpathSync(health.root) !== realpathSync(executorRoot)) throw new Error('executor health names a different cache root')
  const options = { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 }
  const { stdout: processes, stderr: psError } = await run('ps', ['-axo', 'pid=,pgid=,uid='], options)
  if (psError.trim()) throw new Error(`process-group observation incomplete: ${psError.trim()}`)
  const groups = new Map(processes.trim().split('\n').map(line => {
    const [pid, pgid, uid] = line.trim().split(/\s+/).map(Number)
    if (![pid, pgid, uid].every(Number.isSafeInteger)) throw new Error('unreadable process-group observation')
    return [pid, { pgid, uid }]
  }))
  if (groups.get(health.pid)?.uid !== process.getuid()) throw new Error('executor PID is absent or belongs to another user')
  for (const job of health.jobs) {
    if (job.workerPid != null && (!Number.isSafeInteger(job.workerPid) || job.workerPid <= 0)) {
      throw new Error('executor returned an invalid worker PID')
    }
  }
  const serverResponse = await fetch(new URL('/health', serverUrl), { signal: AbortSignal.timeout(5000) })
  if (!serverResponse.ok) throw new Error(`publication observation failed: HTTP ${serverResponse.status}`)
  const server = await serverResponse.json()
  const work = server.buildWork
  if (!server.ok || !work || ![work.active, work.pending].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('server does not report live build/publication work; no staging can be reclaimed')
  }
  // The server's live map retains jobs until publication relays drain, even
  // when cancellation has already been requested.
  const busy = [...health.jobs.map(job => `executor job ${job.project} (worker ${job.workerPid ?? 'preparing'})`),
    ...(work.active || work.pending ? [`server has ${work.active} active build/publication(s), ${work.pending} pending build(s)`] : [])]
  const { stdout: files, stderr: fileError } = await run('lsof', ['-nP', '-a', '-u', String(process.getuid()), '-F', 'pgn'], options)
  if (fileError.trim()) throw new Error(`open-file observation incomplete: ${fileError.trim()}`)
  const held = []
  let pid = null
  let pgid = null
  for (const line of files.split('\n')) {
    if (line.startsWith('p')) { pid = Number(line.slice(1)); pgid = null }
    else if (line.startsWith('g')) pgid = Number(line.slice(1))
    else if (line.startsWith('n/')) {
      // Include cwd as well as open files: a quiet renderer may have closed
      // every input while still owning the instance it will read next.
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(pgid)) throw new Error('open-file observation lacks a PID/process group')
      held.push({ pid, pgid, path: resolve(line.slice(1)) })
    }
  }
  return { observedAt: new Date().toISOString(), busy, held, groups }
}

export function stagingHoldReason(path, tree, observation, now = Date.now()) {
  if (now - tree.newest < STAGING_MIN_AGE_MS) return 'tree has activity within six hours'
  if (observation.busy.length) return observation.busy.join('; ')
  const real = realpathSync(path)
  const owner = observation.held.find(file => inside(real, file.path))
  if (owner) {
    const members = [...observation.groups].filter(([, row]) => row.pgid === owner.pgid).map(([pid]) => pid)
    return `held by PID ${owner.pid}, process group ${owner.pgid} (observed members ${members.join(', ') || 'changed during scan'})`
  }
  return null
}
