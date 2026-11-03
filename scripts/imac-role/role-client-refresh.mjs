#!/usr/bin/env node
// Replace the client (app.html and its built assets) in a served file-reader
// tree, keeping every other byte of that tree.
//
//   prepare  (on the build machine) assemble a candidate tree from a copy of
//            the live tree and a client build, and refuse unless the only
//            differences are app.html plus added, non-map assets/ files that
//            equal the build's bytes and the shell's private config is
//            unchanged, apart from its explicitly declared frontend selection.
//   swap     (on the serving machine) retain the live tree under its root
//            hash, then put the incoming tree in its place with the existing
//            swapPreviewCopyIntoPlace, holding the same locks the preview
//            integration takes.
//   rollback (on the serving machine) put a retained tree back the same way;
//            the tree it replaces is retained first.
//   refresh  prepare and swap within one STATE then LIVE lock interval, using
//            the operator's explicit shared integration-state path.
//
// Each command prints one JSON line describing what it observed.
import { cp, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { existsSync, constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import { assemblePreviewCopy, previewManifest, swapPreviewCopyIntoPlace } from '../../server/lib/publish-copy.mjs'

const ROOT = /^[a-f0-9]{64}$/
const LOCK = { realpath: false, stale: 120000, update: 15000, retries: { retries: 20, minTimeout: 250, maxTimeout: 2000 } }

function shellConfig(html) {
  const match = html.match(/window\.__TLDA_CONFIG__=(.*?)<\/script>/s)
  if (!match) throw new Error('app.html carries no window.__TLDA_CONFIG__')
  return JSON.parse(match[1])
}

/**
 * The differences a client refresh may make: app.html changes, new files under
 * assets/ that are byte-identical to the build, nothing removed, no maps.
 * Returns the added paths; throws naming every other difference.
 */
export function clientOnlyDifference(before, after, dist) {
  const old = new Map(before.files.map(file => [file.path, file.sha256]))
  const next = new Map(after.files.map(file => [file.path, file.sha256]))
  const built = new Map(dist.files.map(file => [file.path, file.sha256]))
  const removed = before.files.filter(file => !next.has(file.path)).map(file => file.path)
  const changed = before.files.filter(file => next.has(file.path) && next.get(file.path) !== file.sha256).map(file => file.path)
  const added = after.files.filter(file => !old.has(file.path))
  const problems = []
  if (removed.length) problems.push(`removed: ${removed.join(', ')}`)
  const otherChanged = changed.filter(path => path !== 'app.html')
  if (otherChanged.length) problems.push(`changed besides app.html: ${otherChanged.join(', ')}`)
  if (!changed.includes('app.html')) problems.push('app.html is unchanged, so this is not a client refresh')
  for (const file of added) {
    if (!file.path.startsWith('assets/')) problems.push(`added outside assets/: ${file.path}`)
    else if (file.path.endsWith('.map')) problems.push(`added source map: ${file.path}`)
    else if (built.get(file.path) !== file.sha256) problems.push(`added asset differs from the build: ${file.path}`)
  }
  if (problems.length) throw new Error(`prepared tree is not a client-only change of ${before.rootSha256}:\n  ${problems.join('\n  ')}`)
  return added.map(file => file.path)
}

async function absent(path, what) {
  try { await lstat(path) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  throw new Error(`${what} already exists at ${path}`)
}

async function root(path) { return (await previewManifest(path)).rootSha256 }

export async function prepare({ baseline, dist, configDir, into }) {
  await absent(into, 'prepared output')
  const before = await previewManifest(baseline)
  const manifest = JSON.parse(await readFile(join(baseline, 'manifest.json'), 'utf8'))
  const entries = Object.entries(manifest.documents || {})
  if (entries.length !== 1) throw new Error(`${baseline}/manifest.json names ${entries.length} documents; a client refresh carries exactly one`)
  const [[name, record]] = entries
  await assemblePreviewCopy({ outputDir: baseline, into, distDir: dist, configDir, document: { name, record } })
  try {
    const after = await previewManifest(into)
    const added = clientOnlyDifference(before, after, await previewManifest(dist))
    const oldConfig = shellConfig(await readFile(join(baseline, 'app.html'), 'utf8'))
    const newConfig = shellConfig(await readFile(join(into, 'app.html'), 'utf8'))
    // Frontend is the selected client composition, not backend authority. Its
    // validated destination declaration may change during a client-only
    // cutover; every endpoint, credential policy and other config field must
    // still equal the served baseline exactly.
    const withoutFrontend = ({ frontend: _selection, ...authority }) => authority
    if (JSON.stringify(withoutFrontend(newConfig)) !== JSON.stringify(withoutFrontend(oldConfig))) throw new Error(`the shell's private config differs from the baseline's; ${configDir} is not this tree's configuration`)
    if (await root(baseline) !== before.rootSha256) throw new Error(`baseline ${baseline} changed while preparing`)
    return { baselineRoot: before.rootSha256, preparedRoot: after.rootSha256, prepared: into, files: after.files.length, added }
  } catch (error) {
    await rm(into, { recursive: true, force: true })
    throw error
  }
}

// A retained tree is named by its root hash, so a second retain of the same
// tree is a check rather than a second copy.
async function retain(live, liveRoot, retainedDir) {
  const target = join(retainedDir, liveRoot)
  if (existsSync(target)) {
    const found = await root(target)
    if (found !== liveRoot) throw new Error(`retained ${target} has root ${found}, not ${liveRoot}`)
    return target
  }
  await mkdir(retainedDir, { recursive: true })
  const staging = `${target}.staging`
  await rm(staging, { recursive: true, force: true })
  await cp(live, staging, { recursive: true, mode: constants.COPYFILE_FICLONE })
  const copied = await root(staging)
  if (copied !== liveRoot) {
    await rm(staging, { recursive: true, force: true })
    throw new Error(`copy of ${live} has root ${copied}, not ${liveRoot}; nothing was swapped`)
  }
  await rename(staging, target)
  return target
}

async function locked(live, statePath, work) {
  const releases = []
  let operationError
  try {
    // Keep both acquisitions inside try: the LIVE-failure test checks release
    // of already-held STATE. Failure of the first acquisition holds no earlier
    // lock, so that case alone cannot establish this try placement.
    // proper-lockfile's 15-second mtime updater maintains the 120-second stale
    // lease during long whole-tree copying and hashing.
    // The publishers take STATE before LIVE. Lock the actual state path even
    // before its first file exists, so a first publication cannot bypass us.
    releases.push(await lockfile.lock(statePath, LOCK))
    releases.push(await lockfile.lock(live, LOCK))
    return await work()
  } catch (error) {
    operationError = error
    throw error
  } finally {
    const errors = []
    for (const release of releases.reverse()) {
      try { await release() } catch (error) { errors.push(error) }
    }
    if (errors.length) {
      if (operationError) errors.unshift(operationError)
      throw new AggregateError(errors, `client refresh locks for ${statePath} and ${live}: ${errors.map(error => error.message).join('; ')}`)
    }
  }
}

export async function swap({ live, incoming, expectLive, expectIncoming, retainedDir, statePath = `${live}.integration-state.json` }) {
  if (!ROOT.test(expectLive) || !ROOT.test(expectIncoming)) throw new Error('swap needs full 64-hex expected live and incoming roots')
  return locked(live, statePath, () => swapUnderLock({ live, incoming, expectLive, expectIncoming, retainedDir }))
}

async function swapUnderLock({ live, incoming, expectLive, expectIncoming, retainedDir }) {
  await absent(`${live}.previous`, 'an unfinished earlier swap')
  const liveRoot = await root(live)
  if (liveRoot !== expectLive) throw new Error(`live ${live} has root ${liveRoot}, expected ${expectLive}; nothing was swapped`)
  const incomingRoot = await root(incoming)
  if (incomingRoot !== expectIncoming) throw new Error(`incoming ${incoming} has root ${incomingRoot}, expected ${expectIncoming}; nothing was swapped`)
  const retained = await retain(live, liveRoot, retainedDir)
  const started = new Date().toISOString()
  await swapPreviewCopyIntoPlace({ incoming, staticDir: live })
  const served = await root(live)
  if (served !== expectIncoming) throw new Error(`after the swap ${live} has root ${served}, expected ${expectIncoming}; retained ${retained} holds ${liveRoot}`)
  return { live, previousRoot: liveRoot, retained, liveRoot: served, started, swapped: new Date().toISOString() }
}

export async function refresh({ live, statePath, dist, configDir, into, retainedDir }) {
  if (!statePath) throw new Error('refresh requires --state-path naming the mirror publisher\'s actual shared integration-state file')
  return locked(live, statePath, async () => {
    const prepared = await prepare({ baseline: live, dist, configDir, into })
    const swapped = await swapUnderLock({ live, incoming: into, expectLive: prepared.baselineRoot,
      expectIncoming: prepared.preparedRoot, retainedDir })
    return { statePath, ...prepared, ...swapped }
  })
}

export async function rollback({ live, to, expectLive, retainedDir, statePath = `${live}.integration-state.json` }) {
  if (!ROOT.test(to)) throw new Error('rollback needs the full 64-hex root of a retained tree')
  const source = join(retainedDir, to)
  if (await root(source) !== to) throw new Error(`retained ${source} does not hold root ${to}`)
  const incoming = `${live}.rollback-incoming`
  await absent(incoming, 'a rollback incoming tree')
  await cp(source, incoming, { recursive: true, mode: constants.COPYFILE_FICLONE })
  try {
    return await swap({ live, incoming, expectLive, expectIncoming: to, retainedDir, statePath })
  } finally {
    await rm(incoming, { recursive: true, force: true })
  }
}

function options(argv) {
  const values = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error(`expected --name value pairs, got ${argv.slice(i).join(' ')}`)
    values[argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[i + 1]
  }
  return values
}

const USAGE = `usage:
  role-client-refresh.mjs refresh  --live <served dir> --state-path <actual shared integration-state file> --dist <client dist> --config-dir <deployment config> --into <new dir> --retained-dir <dir>
  role-client-refresh.mjs prepare  --baseline <live-tree copy> --dist <client dist> --config-dir <deployment config> --into <new dir>
  role-client-refresh.mjs swap     --live <served dir> --incoming <dir> --expect-live <root> --expect-incoming <root> --retained-dir <dir> [--state-path <shared integration-state file>]
  role-client-refresh.mjs rollback --live <served dir> --to <retained root> --expect-live <root> --retained-dir <dir> [--state-path <shared integration-state file>]`

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2)
  const action = { prepare, swap, rollback, refresh }[command]
  try {
    if (command === '--help') console.log(USAGE)
    else {
      if (!action) throw new Error(USAGE)
      const args = options(rest)
      for (const key of ['baseline', 'dist', 'configDir', 'into', 'live', 'incoming', 'retainedDir', 'statePath']) if (args[key]) args[key] = resolve(args[key])
      if (args.into) await mkdir(dirname(args.into), { recursive: true })
      console.log(JSON.stringify({ command, ...await action(args) }))
    }
  } catch (error) {
    console.error(`role-client-refresh ${command || ''}: ${error.message}`)
    process.exitCode = 1
  }
}
