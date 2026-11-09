import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import YAML from 'yaml'
import { configHash, prepareReaderTransition } from '../../scripts/fly-reader-config.mjs'
import { installFlyConfig } from '../../scripts/install-fly-config.mjs'
import { requireTeachingOperation } from '../../shared/teaching-guard.mjs'

const quote = text => `'${String(text).replaceAll("'", "'\\''")}'`
function run(command, args, options = {}) {
  try { return (execFileSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...options }) ?? '').toString().trim() }
  catch (error) { throw new Error(`${command} ${args[0]} failed (exit ${error.status ?? 'unknown'}): ${String(error.stderr || 'no diagnostic stderr').slice(0, 1800)}`) }
}
const git = (root, ...args) => {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_COMMON_DIR']) delete env[key]
  return run('git', ['-C', root, ...args], { env })
}
const machines = app => JSON.parse(run('fly', ['machine', 'list', '--app', app, '--json']))
const appMachines = app => machines(app).filter(machine => machine.config?.metadata?.fly_process_group === 'app')
const PIC_CLASSROOM_FIELDS = ['TLDA_SERVER_ENTRY', 'TLDA_CLASSROOM_DB', 'TLDA_CLASSROOM_FILES_DIR', 'TLDA_CLASSROOM_ROOMS_DIR']
function machineSettings(config) {
  const value = { ...config, metadata: { ...config.metadata } }
  delete value.image
  // Fly rewrites these observed deployment-provenance labels on image updates.
  // Process group, platform, guest, mounts, environment and all other keys stay pinned.
  for (const key of ['fly_builder_id', 'fly_flyctl_version', 'fly_release_id', 'fly_release_version']) delete value.metadata[key]
  return value
}
function changedMachineFields(expected, observed) {
  const fields = [...new Set([...Object.keys(expected), ...Object.keys(observed)])]
    .filter(key => key !== 'env' && !isDeepStrictEqual(expected[key], observed[key]))
  for (const key of new Set([...Object.keys(expected.env || {}), ...Object.keys(observed.env || {})])) {
    if (!isDeepStrictEqual(expected.env?.[key], observed.env?.[key])) fields.push(`env.${key}`)
  }
  return fields.sort().join(', ') || 'none'
}
/** Pin only the existing Pic entry's four reviewed selector/storage settings. */
export function prepareFlyReaderMachineSettings(config, flyConfig, deployment) {
  if (deployment !== 'pic') return machineSettings(config)
  const env = { ...config.env }
  for (const name of PIC_CLASSROOM_FIELDS) {
    const matches = [...flyConfig.matchAll(new RegExp(`^\\s*${name}\\s*=\\s*("[^"\\\\]*")\\s*$`, 'gm'))]
    if (matches.length !== 1) throw new Error(`Pic reader cutover requires one explicit ${name} in its reviewed Fly declaration`)
    env[name] = JSON.parse(matches[0][1])
  }
  if (env.TLDA_SERVER_ENTRY !== 'classroom'
    || !['TLDA_CLASSROOM_DB', 'TLDA_CLASSROOM_FILES_DIR', 'TLDA_CLASSROOM_ROOMS_DIR'].every(name => env[name].startsWith('/'))) {
    throw new Error('Pic reader cutover requires the Classroom entry and explicit absolute storage paths')
  }
  return machineSettings({ ...config, env })
}
/** A proposed snapshot cannot authorize changes beyond the four entry fields. */
export function validateFlyReaderMachineSettings(config, proposed, deployment) {
  const original = machineSettings(config)
  // Retained pre-selector operations remain restricted to their original state.
  if (!proposed || isDeepStrictEqual(proposed, original)) return original
  if (deployment !== 'pic') throw new Error('Only the Pic reader cutover may change its four entry settings')
  const env = { ...config.env }
  for (const name of PIC_CLASSROOM_FIELDS) {
    if (typeof proposed.env?.[name] !== 'string') throw new Error(`Prepared machine settings require ${name}`)
    env[name] = proposed.env[name]
  }
  const scoped = machineSettings({ ...config, env })
  if (!isDeepStrictEqual(proposed, scoped)) throw new Error(`Prepared machine settings change fields outside the four Pic entry settings: ${changedMachineFields(scoped, proposed)}`)
  return scoped
}
function remote(app, machine, code) {
  return run('fly', ['ssh', 'console', '--quiet', '--app', app, '--machine', machine,
    '-C', `node --input-type=module -e ${quote(code)}`], { stdio: ['ignore', 'pipe', 'pipe'] })
}
const readPair = (app, machine) => JSON.parse(remote(app, machine,
  `import {readFileSync} from 'node:fs';const dir='/app/server/persist/tlda-config';process.stdout.write(JSON.stringify(Object.fromEntries(['server.yaml','daemon.yaml'].map(f=>[f,readFileSync(dir+'/'+f).toString('base64')]))));`))

/** A direct receiver call has no Git push to transfer its source objects. */
export function prepareFlyReaderRevision({ canonicalRepo, deployRoot, deployment, sourceRevision, previousRevision }) {
  const target = join(deployRoot, deployment)
  if (git(canonicalRepo, 'rev-parse', 'refs/heads/main') !== sourceRevision
    || git(target, 'rev-parse', 'refs/heads/main') !== previousRevision) throw new Error('Pinned source or deployment revision changed before reader apply')
  git(target, 'fetch', '--no-tags', '--no-write-fetch-head', canonicalRepo, sourceRevision)
  git(target, 'cat-file', '-e', `${sourceRevision}^{commit}`)
}

export function verifyFlyReaderPrecondition(operation) {
  const current = appMachines(operation.app)
  if (current.length !== 1 || current[0].id !== operation.machine.id || current[0].state !== 'started'
    || !isDeepStrictEqual(current[0].config, operation.machine.config)) throw new Error('Selected app machine changed before the reader cutover')
  const actual = readPair(operation.app, operation.machine.id)
  if (configHash(Buffer.from(actual['server.yaml'], 'base64')) !== operation.transition.expectedServer
    || configHash(Buffer.from(actual['daemon.yaml'], 'base64')) !== operation.transition.expectedDaemon) {
    throw new Error('Installed pair changed before reader cutover; fixed precondition was not refreshed')
  }
}

async function verifyServing(base, sha) {
  let last = 'no response observed'
  const end = Date.now() + 60_000
  do {
    try {
      const build = await fetch(base + '/api/build-info', { signal: AbortSignal.timeout(5000) })
      const value = await build.json()
      const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(5000) })
      const status = await health.json()
      const healthy = status.service === 'classroom' ? status.status === 'ok' : status.ok === true
      if (build.ok && value.gitSha === sha && health.ok && healthy) return
      last = `build HTTP ${build.status}, served ${value.gitSha || 'unidentified'}; health HTTP ${health.status}, service ${status.service || 'unified'}, status ${status.status ?? status.ok}`
    } catch (error) { last = error.message }
    await new Promise(resolve => setTimeout(resolve, 1000))
  } while (Date.now() < end)
  throw new Error(`Serving verification for ${sha} failed at ${new Date().toISOString()}: ${last}`)
}

/** The selected declaration and configured receiver choose the destination together. */
export async function applyFlyReaderConfig({ file, expectedServer, expectedDaemon, dryRun, applyLog, teaching = {} }) {
  if (!file) throw new Error('Fly reader apply requires --from <deployment-owned server.yaml> and both --expect-server / --expect-daemon hashes')
  const source = realpathSync(file), deployment = basename(dirname(source))
  const privateRoot = dirname(dirname(source)), deployRoot = dirname(dirname(privateRoot))
  if (basename(source) !== 'server.yaml' || basename(privateRoot) !== 'deployments' || basename(dirname(privateRoot)) !== 'config') {
    throw new Error('--from must select the existing deployment-owned config/deployments/<deployment>/server.yaml')
  }
  const root = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '')
  const branch = git(root, 'symbolic-ref', '--short', 'HEAD'), sha = git(root, 'rev-parse', 'HEAD')
  if (branch !== 'main') throw new Error('Fly reader apply runs only from canonical main; worktrees are for source checks')
  const flyConfig = git(root, 'show', `${sha}:fly.${deployment}.toml`)
  const app = flyConfig.match(/^app\s*=\s*"([a-z0-9-]+)"\s*$/m)?.[1]
  const selected = flyConfig.match(/^\s*TLDA_DEPLOYMENT\s*=\s*"([a-z0-9-]+)"\s*$/m)?.[1]
  if (!app || selected !== deployment) throw new Error('The existing Fly configuration does not select this private deployment')
  if (!dryRun && deployment !== 'pic') await requireTeachingOperation('config-apply', { ...teaching, target: deployment })
  const selectedMachines = appMachines(app)
  if (selectedMachines.length !== 1 || selectedMachines[0].state !== 'started') throw new Error('Reader apply requires exactly one running app machine; edge machines are excluded')
  const machine = selectedMachines[0], captured = readPair(app, machine.id)
  const targetMachineSettings = prepareFlyReaderMachineSettings(machine.config, flyConfig, deployment)
  const server = readFileSync(source), daemon = readFileSync(join(dirname(source), 'daemon.yaml'))
  const transition = prepareReaderTransition({ deployment, server,
    oldServer: Buffer.from(captured['server.yaml'], 'base64'), daemon: Buffer.from(captured['daemon.yaml'], 'base64'), expectedServer, expectedDaemon })
  if (configHash(daemon) !== expectedDaemon) throw new Error('The declared daemon differs from the pinned installed daemon')
  installFlyConfig(privateRoot, [{ deployment, installed: dirname(source) }], { dryRun: true })
  const old = git(join(deployRoot, deployment), 'rev-parse', 'refs/heads/main')
  const configuration = YAML.parse(daemon.toString())
  const environment = configuration.environments.values[configuration.environments.default]
  const healthBase = environment.database.replace(/\/$/, '')
  await verifyServing(healthBase, old)
  console.log(`Reader configuration: ${deployment}; app machine ${machine.id}; source ${sha}`)
  console.log(`Pinned installed server ${expectedServer}; daemon ${expectedDaemon}`)
  console.log(`Prepared server ${transition.serverHash}; only classroomReaderUrls changes${transition.removedKeys.length ? `, and ${transition.removedKeys.join(' and ')} removed` : ''}`)
  console.log(JSON.stringify({ before: YAML.parse(Buffer.from(transition.oldServer, 'base64').toString()).classroomReaderUrls,
    after: YAML.parse(server.toString()).classroomReaderUrls }))
  if (dryRun) { console.log('Dry run: no installed files, machines, deployment refs or source declarations changed'); return }
  const operation = join(applyLog.directory, `${applyLog.id}-fly-readers.json`)
  const request = JSON.stringify({ version: 1, deployment, app, canonicalRepo: root, sourceRevision: sha,
    previousRevision: old, machine, transition, deployRoot, healthBase,
    originalConfig: join(applyLog.directory, `${applyLog.id}-original-machine.json`), targetMachineSettings, applyLog })
  writeFileSync(operation, request, { flag: 'wx', mode: 0o600 })
  const originalConfig = join(applyLog.directory, `${applyLog.id}-original-machine.json`)
  writeFileSync(originalConfig, JSON.stringify(machine.config), { flag: 'wx', mode: 0o600 })
  if (git(root, 'rev-parse', 'HEAD') !== sha || !readFileSync(source).equals(server)
    || !readFileSync(join(dirname(source), 'daemon.yaml')).equals(daemon)) throw new Error('Prepared source changed before apply')
  verifyFlyReaderPrecondition(JSON.parse(request))
  prepareFlyReaderRevision(JSON.parse(request))
  await new Promise((resolve, reject) => {
    const child = spawn(join(deployRoot, deployment, 'hooks/pre-receive'), [], {
      cwd: root, env: { ...process.env, GIT_DIR: join(root, '.git'), TLDA_READER_CONFIG_APPLY: operation,
        TLDA_READER_CONFIG_APPLY_HASH: configHash(request) }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let tail = ''
    for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on('data', bytes => { output.write(bytes); tail = (tail + bytes.toString()).slice(-12_000) })
    }
    child.on('error', reject)
    child.on('close', (code, signal) => code === 0 ? resolve() : reject(new Error(
      `Guarded reader configuration apply failed at ${new Date().toISOString()} (exit ${code}, signal ${signal || 'none'}). Receiver evidence:\n${tail}\nRetained private operation: ${operation}`)))
  })
}

/** Called by the receiver while its existing deploy lock is still held. */
export async function completeFlyReaderConfig(operation) {
  const { app, machine, transition, healthBase, sourceRevision: sha, previousRevision: old, deployRoot, deployment } = operation
  const current = appMachines(app)
  const target = validateFlyReaderMachineSettings(machine.config, operation.targetMachineSettings, deployment)
  if (current.length !== 1 || current[0].id !== machine.id || current[0].state !== 'started'
    || !isDeepStrictEqual(machineSettings(current[0].config), target)) {
    const observed = current[0]
    throw new Error(`Deployed app machine differs from the exact prepared settings at ${new Date().toISOString()}: expected ${machine.id}, observed ${observed?.id || 'absent'}, state ${observed?.state || 'absent'}, changed fields ${observed ? changedMachineFields(target, machineSettings(observed.config)) : 'machine absent'}`)
  }
  const actual = readPair(app, machine.id)
  if (configHash(Buffer.from(actual['server.yaml'], 'base64')) !== transition.serverHash
    || configHash(Buffer.from(actual['daemon.yaml'], 'base64')) !== transition.expectedDaemon) throw new Error('Installed pair did not reach the prepared hashes')
  await verifyServing(healthBase, sha)
  for (const base of YAML.parse(Buffer.from(transition.server, 'base64').toString()).classroomReaderUrls) {
    const origin = new URL(base).origin
    const response = await fetch(healthBase + '/api/classroom/me', { method: 'OPTIONS', headers: { Origin: origin }, signal: AbortSignal.timeout(10000) })
    if (response.status !== 204 || response.headers.get('access-control-allow-origin') !== origin
      || response.headers.get('access-control-allow-credentials') !== 'true') throw new Error(`Loaded reader transport did not admit ${origin}`)
  }
  git(join(deployRoot, deployment), 'update-ref', 'refs/heads/main', sha, old)
  console.log('Fly reader configuration applied: installed pair, served revision, health and configured credentialed origins verified')
}

/** A stopped app gets an attended maintenance boot, never an old-image boot on new YAML. */
export async function rollbackReaderConfig({ app, deployment, machine, transition, originalConfig, targetMachineSettings, applyLog, healthBase, previousRevision: old }) {
  const current = appMachines(app)
  if (current.length !== 1 || current[0].id !== machine.id) throw new Error('App machine identity changed; refusing to restore a different machine')
  const observed = machineSettings(current[0].config)
  const target = validateFlyReaderMachineSettings(machine.config, targetMachineSettings, deployment)
  if (!isDeepStrictEqual(machineSettings(machine.config), observed)
    && !isDeepStrictEqual(target, observed)) {
    throw new Error(`App machine ${machine.id} settings changed outside the exact prepared cutover at ${new Date().toISOString()}; refusing to overwrite unrelated settings. Changed fields against the prepared state: ${changedMachineFields(target, observed)}`)
  }
  let maintenance = false
  if (current[0].state !== 'started') {
    const config = { ...current[0].config, init: { exec: ['/bin/sleep', '600'] }, restart: { policy: 'no' } }
    const file = join(applyLog.directory, `${applyLog.id}-rollback-machine.json`)
    writeFileSync(file, JSON.stringify(config), { flag: 'wx', mode: 0o600 })
    run('fly', ['machine', 'update', machine.id, '--app', app, '--machine-config', file, '--yes'], { stdio: 'inherit' })
    maintenance = true
  }
  const actual = readPair(app, machine.id)
  const serverHash = configHash(Buffer.from(actual['server.yaml'], 'base64')), daemonHash = configHash(Buffer.from(actual['daemon.yaml'], 'base64'))
  if (daemonHash !== transition.expectedDaemon || ![transition.expectedServer, transition.serverHash].includes(serverHash)) throw new Error('Rollback found configuration outside the exact pinned transition; no old image started')
  if (serverHash === transition.serverHash) {
    // The immutable new-image payload retains this operation's exact preimage.
    // Neither private YAML nor credentials travel in command arguments.
    const code = `import {readFileSync} from 'node:fs';import {applyReaderTransition} from '/app/scripts/fly-reader-config.mjs';const t=JSON.parse(readFileSync('/opt/tlda/reader-transition.json'));console.log(JSON.stringify(applyReaderTransition('/app/server/persist/tlda-config',t,{reverse:true})));`
    remote(app, machine.id, code)
  }
  const restored = readPair(app, machine.id)
  if (configHash(Buffer.from(restored['server.yaml'], 'base64')) !== transition.expectedServer
    || configHash(Buffer.from(restored['daemon.yaml'], 'base64')) !== transition.expectedDaemon) throw new Error('Rollback did not restore the old installed pair')
  if (maintenance || JSON.stringify(current[0].config) !== JSON.stringify(machine.config)) {
    run('fly', ['machine', 'update', machine.id, '--app', app, '--machine-config', originalConfig, '--yes'], { stdio: 'inherit' })
  }
  await verifyServing(healthBase, old)
  const finalPair = readPair(app, machine.id), finalMachines = appMachines(app)
  if (configHash(Buffer.from(finalPair['server.yaml'], 'base64')) !== transition.expectedServer
    || configHash(Buffer.from(finalPair['daemon.yaml'], 'base64')) !== transition.expectedDaemon
    || finalMachines.length !== 1 || finalMachines[0].config.image !== machine.config.image
    || !isDeepStrictEqual(machineSettings(finalMachines[0].config), machineSettings(machine.config))) throw new Error('Final rollback state differs from the original pair, image or machine settings')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [step, file] = process.argv.slice(2), bytes = readFileSync(file)
    if (configHash(bytes) !== process.env.TLDA_READER_CONFIG_APPLY_HASH) throw new Error('Reader operation changed after preparation')
    const operation = JSON.parse(bytes)
    if (step === 'complete') await completeFlyReaderConfig(operation)
    else if (step === 'rollback') {
      await rollbackReaderConfig(operation)
      console.log('Rollback verified: old installed YAML restored before old-image startup; original revision and health verified')
    } else throw new Error('Unknown internal reader-apply step')
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
