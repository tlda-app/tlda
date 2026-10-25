import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import YAML from 'yaml'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

const loops = ['testing', 'preview', 'static', 'executor', 'preview-integration', 'voice']
const delay = ms => new Promise(done => setTimeout(done, ms))
const json = file => JSON.parse(readFileSync(file, 'utf8'))

export function validateHostedRoleAddition(before, after) {
  validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
  const { hostedEvents: oldHosted, ...oldRest } = before
  const { hostedEvents: newHosted, ...newRest } = after
  if (!isDeepStrictEqual(oldRest, newRest) || !oldHosted || !newHosted) throw new Error('Role apply accepts only hosted binding additions and explicit OpenAI parent enrollment')
  const { bindings: oldBindings, ...oldSettings } = oldHosted
  const { bindings: newBindings, ...newSettings } = newHosted
  if (!isDeepStrictEqual(oldSettings, newSettings)) throw new Error('Role apply cannot change hosted namespace or callback settings')
  const enrolled = []
  for (const binding of oldBindings) {
    const next = newBindings.find(row => row.recipientId === binding.recipientId)
    if (isDeepStrictEqual(next, binding)) continue
    const { openaiCloud, ...preserved } = next || {}
    if (!binding.claudeCloud && !binding.openaiCloud && openaiCloud && isDeepStrictEqual(preserved, binding)) enrolled.push(next)
    else throw new Error(`Role apply must preserve existing binding ${binding.recipientId}`)
  }
  const added = newBindings.filter(binding => !oldBindings.some(row => row.recipientId === binding.recipientId))
  const openai = added.filter(binding => binding.openaiCloud)
  if (enrolled.length || openai.length) {
    if (enrolled.length > 1 || !openai.length || openai.length !== added.length) throw new Error('Role apply accepts explicit OpenAI members for one existing owner, with at most one parent enrollment')
    const parent = enrolled[0] || oldBindings.find(binding => binding.openaiCloud?.owner === openai[0].openaiCloud.owner)
    if (!parent) throw new Error('Role apply OpenAI members require an existing owner or explicit parent enrollment')
    const scope = binding => Object.fromEntries(Object.entries(binding).filter(([key]) => !['recipientId', 'hostedThreadId', 'openaiCloud'].includes(key)))
    if (openai.some(member => member.openaiCloud.owner !== parent.openaiCloud.owner || !isDeepStrictEqual(scope(parent), scope(member)))) throw new Error('Role apply OpenAI members must preserve the existing owner credential and scopes')
    return added
  }
  for (const binding of added) {
    if (!binding.claudeCloud || !oldBindings.some(row => row.tokenEnv === binding.tokenEnv && isDeepStrictEqual(row.claudeCloud, binding.claudeCloud))) throw new Error('Role apply additions must use an existing Claude owner account and credential variable')
  }
  return added
}

// Ordinary Claude joins migrate in two separate applies: add one known account's
// machine, then remove one unchanged hosted binding after its native join works.
// All other settings and every remaining binding stay exactly as declared.
export function validateCloudRoleMigration(before, after) {
  validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
  const { hostedEvents: oldHosted, cloudMachines: oldMachines = {}, ...oldRest } = before
  const { hostedEvents: newHosted, cloudMachines: newMachines = {}, ...newRest } = after
  if (!isDeepStrictEqual(oldRest, newRest) || !oldHosted || !newHosted) throw new Error('Cloud migration must preserve unrelated role settings')
  const { bindings: oldBindings, ...oldSettings } = oldHosted
  const { bindings: newBindings, ...newSettings } = newHosted
  if (!isDeepStrictEqual(oldSettings, newSettings)) throw new Error('Cloud migration must preserve hosted namespace and callback settings')
  for (const [name, machine] of Object.entries(oldMachines)) {
    if (!isDeepStrictEqual(newMachines[name], machine)) throw new Error(`Cloud migration must preserve existing machine ${name}`)
  }
  const addedMachines = Object.keys(newMachines).filter(name => !Object.hasOwn(oldMachines, name))
  const removed = oldBindings.filter(binding => !newBindings.some(row => row.recipientId === binding.recipientId))
  if (!isDeepStrictEqual(newBindings, oldBindings.filter(binding => !removed.includes(binding)))) throw new Error('Cloud migration must preserve remaining bindings exactly and cannot add bindings')
  if (!((addedMachines.length === 1 && removed.length === 0) || (addedMachines.length === 0 && removed.length === 1))) throw new Error('Cloud migration adds one machine or removes one Claude binding in separate stages')
  for (const name of addedMachines) {
    const account = newMachines[name].accountContext
    if (!oldBindings.some(binding => binding.claudeCloud?.accountContext === account)) throw new Error('Cloud machine must use an existing hosted Claude account')
    if (Object.values(newMachines).filter(machine => machine.accountContext === account).length !== 1) throw new Error('Claude account must name exactly one cloud machine')
  }
  for (const binding of removed) {
    if (!binding.claudeCloud || Object.values(newMachines).filter(machine => machine.accountContext === binding.claudeCloud.accountContext).length !== 1) throw new Error('Only a Claude binding with one configured account machine can be removed')
  }
  return { added: [], removed, addedMachines }
}

// A cloud machine's launch routine alone: its routine id and the name of the
// server variable holding its fire token. Every other setting, every machine's
// provider and account, and every binding stay exactly as declared.
export function validateCloudLaunchChange(before, after) {
  validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
  const strip = machines => Object.fromEntries(Object.entries(machines || {}).map(([name, { launch: _launch, ...machine }]) => [name, machine]))
  const { cloudMachines: oldMachines, ...oldRest } = before
  const { cloudMachines: newMachines, ...newRest } = after
  if (!oldMachines || !newMachines || !isDeepStrictEqual(oldRest, newRest) || !isDeepStrictEqual(strip(oldMachines), strip(newMachines))) {
    throw new Error('Cloud launch apply changes only an existing cloud machine\'s launch routine and must preserve every other setting')
  }
  const launchChanged = Object.keys(newMachines).filter(name => !isDeepStrictEqual(oldMachines[name].launch, newMachines[name].launch))
  for (const name of launchChanged) {
    if (newMachines[name].launch?.tokenEnv?.startsWith('IMAC_')) throw new Error(`cloudMachines.${name}.launch.tokenEnv cannot use the role's IMAC_ settings namespace`)
  }
  return { added: [], launchChanged }
}

export function validateMacRoleConfigChange(before, after) {
  if (!isDeepStrictEqual(before.hostedEvents?.ownerLabelEnrollment, after.hostedEvents?.ownerLabelEnrollment)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { hostedEvents: oldHosted, ...oldRest } = before
    const { hostedEvents: newHosted, ...newRest } = after
    if (!oldHosted || !newHosted) throw new Error('Owner label policy apply requires existing hosted configuration')
    const { ownerLabelEnrollment: _oldPolicy, ...oldSettings } = oldHosted
    const { ownerLabelEnrollment: _newPolicy, ...newSettings } = newHosted
    if (!isDeepStrictEqual(oldRest, newRest) || !isDeepStrictEqual(oldSettings, newSettings)) {
      throw new Error('Owner label policy apply must preserve every unrelated role setting and hosted binding')
    }
    return { added: [], ownerLabelEnrollmentChanged: true }
  }
  // The broker section alone: its shape is checked by the schema; its secret
  // and the broker itself are the operator's, at the cutover that uses them.
  if (!isDeepStrictEqual(before.broker, after.broker)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { broker: _oldBroker, ...oldRest } = before
    const { broker: _newBroker, ...newRest } = after
    if (!isDeepStrictEqual(oldRest, newRest)) throw new Error('Broker apply must preserve every unrelated role setting')
    return { added: [], brokerChanged: true }
  }
  if (!isDeepStrictEqual(before.diskHealth, after.diskHealth)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { diskHealth: _oldDisk, ...oldRest } = before
    const { diskHealth: _newDisk, ...newRest } = after
    if (!isDeepStrictEqual(oldRest, newRest)) throw new Error('Disk health apply must preserve every unrelated role setting')
    return { added: [], diskHealthChanged: true }
  }
  const withoutLaunch = machines => machines && Object.fromEntries(Object.entries(machines).map(([name, { launch: _launch, ...machine }]) => [name, machine]))
  if (before.cloudMachines && after.cloudMachines && !isDeepStrictEqual(before.cloudMachines, after.cloudMachines)
    && isDeepStrictEqual(withoutLaunch(before.cloudMachines), withoutLaunch(after.cloudMachines))) {
    return validateCloudLaunchChange(before, after)
  }
  const cloudMigration = !isDeepStrictEqual(before.cloudMachines, after.cloudMachines)
    || before.hostedEvents?.bindings.some(binding => !after.hostedEvents?.bindings.some(row => row.recipientId === binding.recipientId))
  return cloudMigration
    ? validateCloudRoleMigration(before, after)
    : { added: validateHostedRoleAddition(before, after) }
}

// The role environment file with one variable set to a fire token, every other
// line kept. The value is checked to be a plain token so the launcher can
// source it; it is never printed.
export function roleEnvironmentWithToken(text, name, value) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.startsWith('IMAC_')) throw new Error(`${name} is not a role credential variable name`)
  if (typeof value !== 'string' || !/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/.test(value)) throw new Error(`${name} in this apply's environment is not a routine fire token (sk-ant-oat01-…)`)
  const kept = text.split('\n').filter(line => !new RegExp(`^\\s*(?:export\\s+)?${name}=`).test(line))
  while (kept.length && kept.at(-1) === '') kept.pop()
  return [...kept, `${name}=${value}`, ''].join('\n')
}

// Why the declared and installed broker sections differ, by field name only:
// a value may be anything, including a misplaced secret. Null when equal.
export function brokerSettingsDrift(declared, installed) {
  if (isDeepStrictEqual(declared, installed)) return null
  if (!declared || !installed) return `Declared and installed broker settings differ before apply: section ${declared ? 'not installed' : 'not declared'}`
  const fields = [...new Set([...Object.keys(declared), ...Object.keys(installed)])]
    .filter(key => !isDeepStrictEqual(declared[key], installed[key]))
  const known = ['url', 'maxBytes', 'maxAge', 'duplicateWindow', 'ackWait', 'user', 'passwordEnv', 'clientWebsocketUrl']
  const named = fields.filter(key => known.includes(key))
  const unknown = fields.length - named.length
  return `Declared and installed broker settings differ before apply: ${[...named, ...(unknown ? [`${unknown} unknown field(s)`] : [])].join(', ')}`
}

export async function transitionMacRoleConfig({ install, stop, start, verify, restore }) {
  await install()
  try {
    await stop()
    await start()
    await verify(false)
  } catch (error) {
    try {
      await stop()
      await restore()
      await start()
      await verify(true)
    } catch (rollback) {
      throw new Error(`${error.message}; role configuration rollback failed: ${rollback.message}`)
    }
    throw new Error(`${error.message}; previous role configuration restored and verified`)
  }
}

function runScript(role, name) {
  return new Promise((accept, reject) => {
    const child = spawn('/bin/sh', [join(role, 'bin', name)], { stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? accept() : reject(new Error(`${name} exited ${code ?? signal}`)))
  })
}

function pids(role) {
  return Object.fromEntries(loops.flatMap(name => ['', '.child'].map(suffix => {
    const file = join(role, 'run', `${name}${suffix}.pid`)
    const pid = existsSync(file) ? Number(readFileSync(file, 'utf8')) : null
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`${name}${suffix}: no valid pid in ${file}`)
    process.kill(pid, 0)
    return [`${name}${suffix}`, pid]
  })))
}

async function fetchJSON(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

async function verifyBindings(origin, config, environment) {
  for (const binding of config.hostedEvents?.bindings || []) {
    const version = '2026-07-28', name = 'hosted_binding'
    const result = await fetchJSON(origin + '/mcp/hosted', { method: 'POST', headers: {
      authorization: 'Bearer ' + environment[binding.tokenEnv], 'content-type': 'application/json',
      'mcp-protocol-version': version, 'mcp-method': 'tools/call', 'mcp-name': name,
      'x-tlda-hosted-thread': binding.hostedThreadId,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: {}, _meta: {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'tlda-config-apply', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } }) })
    const value = result.result?.structuredContent
    if (result.error || result.result?.isError || value?.recipient_id !== binding.recipientId || value?.hosted_thread_id !== binding.hostedThreadId) throw new Error(`Hosted binding not confirmed for ${binding.recipientId} / ${binding.hostedThreadId}`)
    if (binding.openaiCloud && value.configured_conversation_fingerprint !== binding.openaiCloud.sessionHash) throw new Error(`Configured OpenAI conversation fingerprint not confirmed for ${binding.recipientId}`)
    console.log(`Verified hosted binding ${binding.recipientId} / ${binding.hostedThreadId}`)
    if (binding.openaiCloud) console.log('  Configuration loaded; native conversation selection and subsequent-turn acceptance require actual hosted client checks.')
  }
}

async function verifyRole(role, sha, configs, environment, priorPids = null) {
  const current = pids(role)
  for (const [name, pid] of Object.entries(current)) {
    if (priorPids?.[name] === pid) throw new Error(`${name} still has old pid ${pid}`)
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim()
    const expected = name.startsWith('testing') || name.startsWith('preview.') || name === 'preview'
      ? 'unified-server.mjs' : name.startsWith('preview-integration') ? 'preview-integration-watch.mjs'
      : name.startsWith('static') ? 'serve-static-dir.mjs' : name.startsWith('executor') ? 'build-executor.mjs' : 'deepgram-sdk-bridge.mjs'
    if (!command.includes(expected)) throw new Error(`${name} pid ${pid} runs an unexpected command: ${command}`)
  }
  const cfg = json(join(role, 'config/deploy.json'))
  for (const origin of ['http://127.0.0.1:5176', 'http://127.0.0.1:5179', cfg.testingOrigin, cfg.previewOrigin]) {
    const info = await fetchJSON(origin + '/api/build-info')
    if (info.gitSha !== sha || info.branch !== 'main') throw new Error(`${origin} serves ${info.gitSha} on ${info.branch}; expected main ${sha}`)
    const health = await fetchJSON(origin + '/api/health')
    if (health.ok !== true || health.store !== 'up') throw new Error(`${origin} store is not healthy`)
  }
  const executor = await fetchJSON('http://127.0.0.1:7711/health')
  if (executor.ok !== true || executor.revision !== sha) throw new Error(`Executor is not healthy at ${sha}`)
  const staticResponse = await fetch('http://127.0.0.1:5180/', { signal: AbortSignal.timeout(5000) })
  await staticResponse.body?.cancel()
  if (!staticResponse.ok) throw new Error(`Static reader returned HTTP ${staticResponse.status}`)
  await new Promise((accept, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: 8180 })
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('Voice port 8180 timed out')) })
    socket.once('error', reject)
    socket.once('connect', () => { socket.destroy(); accept() })
  })
  for (const [origin, config] of configs) {
    if (origin === 'http://127.0.0.1:5176' && !isDeepStrictEqual(YAML.parse(readFileSync(join(role, 'data/tlda-config/server.yaml'), 'utf8')), config)) throw new Error('Installed testing role configuration differs from the requested configuration')
    await verifyBindings(origin, config, environment)
  }
  console.log(`Verified all six role loops, stores, executor, static reader, voice listener and configured hosted bindings at ${sha}`)
  return current
}

export async function applyMacRoleConfig({ role, file, dryRun, applyLog, environment = process.env }) {
  const checkout = realpathSync(join(role, 'checkout'))
  const runningRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)))
  if (runningRoot !== checkout) throw new Error(`Role configuration must run from its canonical checkout ${checkout}; this CLI runs from ${runningRoot}`)
  const git = args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim()
  if (git(['symbolic-ref', '--short', 'HEAD']) !== 'main') throw new Error('Role checkout must be on main')
  const sha = git(['rev-parse', 'HEAD'])
  if (existsSync(join(role, 'run/deploy.json'))) throw new Error('An unresolved role deployment prevents config apply')
  for (const script of ['role-stop.sh', 'role-start.sh', 'role-ports.sh']) {
    if (!existsSync(join(role, 'bin', script))) throw new Error(`Installed role script is missing: ${script}`)
  }
  const source = join(role, 'config/deployments/imac-testing/server.yaml')
  const installed = join(role, 'data/tlda-config/server.yaml')
  const before = readFileSync(source, 'utf8'), after = file ? readFileSync(file, 'utf8') : before
  const oldConfig = YAML.parse(before), newConfig = YAML.parse(after)
  const { added, removed = [], addedMachines = [], launchChanged = [], diskHealthChanged = false, ownerLabelEnrollmentChanged = false, brokerChanged = false } = validateMacRoleConfigChange(oldConfig, newConfig)
  // A launch routine's fire token goes into the role environment the launcher
  // sources, taken from this apply's own environment; nothing else is written there.
  const envFile = join(role, 'config/imac.env')
  const envBefore = launchChanged.length ? readFileSync(envFile, 'utf8') : null
  let envAfter = envBefore
  for (const name of launchChanged) {
    const launch = newConfig.cloudMachines[name].launch
    if (launch) envAfter = roleEnvironmentWithToken(envAfter, launch.tokenEnv, environment[launch.tokenEnv])
  }
  const liveConfig = YAML.parse(readFileSync(installed, 'utf8'))
  if (!isDeepStrictEqual(liveConfig.hostedEvents, oldConfig.hostedEvents)) throw new Error('Declared and installed hosted bindings differ before apply')
  if (!isDeepStrictEqual(liveConfig.cloudMachines, oldConfig.cloudMachines)) throw new Error('Declared and installed cloud machines differ before apply')
  if (!isDeepStrictEqual(liveConfig.diskHealth, oldConfig.diskHealth)) throw new Error('Declared and installed disk health settings differ before apply')
  const brokerDrift = brokerSettingsDrift(oldConfig.broker, liveConfig.broker)
  if (brokerDrift) throw new Error(brokerDrift)
  const beforeConfigs = [['http://127.0.0.1:5176', oldConfig]]
  const afterConfigs = [['http://127.0.0.1:5176', newConfig]]
  for (const binding of newConfig.hostedEvents.bindings) {
    if (typeof environment[binding.tokenEnv] !== 'string' || environment[binding.tokenEnv].length < 32) throw new Error(`Required role credential is absent: ${binding.tokenEnv}`)
  }
  const rows = !isDeepStrictEqual(oldConfig, newConfig) ? [{ source, installed, before, after }] : []
  for (const name of launchChanged) {
    const launch = newConfig.cloudMachines[name].launch
    console.log(launch
      ? `  Set cloud machine ${name} launch routine ${launch.routineId}; install ${launch.tokenEnv} from this apply's environment into ${envFile} (value not shown)`
      : `  Remove cloud machine ${name} launch routine; launches through it are refused. Its token variable stays in ${envFile}.`)
  }
  console.log(`Role: ${role}; revision: ${sha}; changed configuration files: ${rows.length}`)
  for (const row of rows) console.log(`  ${row.source} -> ${row.installed}`)
  if (diskHealthChanged) console.log('  Change disk health settings only; thresholds and recipients remain fixed by the installed schema.')
  if (brokerChanged) console.log(`  Change broker settings only (${newConfig.broker ? 'set' : 'removed'}). A server that reads them needs the broker running and ${newConfig.broker?.passwordEnv || 'its password variable'} set; neither is changed here.`)
  if (ownerLabelEnrollmentChanged) console.log('  Change owner-controlled label policy only. Labels are unverified: the same bearer can select other labels or use a fresh label after revocation while capacity remains.')
  for (const binding of newConfig.hostedEvents.bindings) {
    if (binding.openaiCloud && !oldConfig.hostedEvents.bindings.find(row => row.recipientId === binding.recipientId)?.openaiCloud) console.log(`  Configure OpenAI conversation for ${binding.recipientId}`)
  }
  for (const binding of added) console.log(`  Add hosted binding ${binding.recipientId} / ${binding.hostedThreadId}; credential variable ${binding.tokenEnv}`)
  for (const name of addedMachines) console.log(`  Add cloud machine ${name} for an existing Claude account`)
  for (const binding of removed) console.log(`  Remove hosted binding ${binding.recipientId} / ${binding.hostedThreadId}; its native cloud join must already be verified`)
  console.log('Restart scope: testing, preview, static, executor, preview-integration, voice. No launchd or network changes.')
  if (dryRun) { console.log('Dry run: no configuration files or processes changed.'); return }
  const lock = join(role, 'run/config-apply.lock')
  const fd = openSync(lock, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    if (existsSync(join(role, 'run/deploy.json'))) throw new Error('A role deployment started before config apply acquired its lock')
    const previous = await verifyRole(role, sha, beforeConfigs, environment)
    if (!rows.length) return
    // The prior role environment is held in memory for rollback, never in the
    // apply log, because it carries credentials.
    const retained = join(applyLog.directory, `${applyLog.id}-role-prior.json`)
    writeFileSync(retained, JSON.stringify(rows), { mode: 0o600, flag: 'wx' })
    console.log(`Prior configuration retained: ${retained}`)
    const publishFile = (target, text) => {
      const pending = target + `.apply-${process.pid}`
      writeFileSync(pending, text, { mode: 0o600, flag: 'wx' })
      renameSync(pending, target)
    }
    const publish = text => publishFile(source, text)
    const verify = async rollback => {
      const deadline = Date.now() + 60000
      let last
      do {
        try { await verifyRole(role, sha, rollback ? beforeConfigs : afterConfigs, environment, previous); return }
        catch (error) { last = error; console.error(`Role verification: ${error.message}`) }
        await delay(500)
      } while (Date.now() < deadline)
      throw last
    }
    await transitionMacRoleConfig({
      install: async () => {
        if (readFileSync(source, 'utf8') !== before || (file && readFileSync(file, 'utf8') !== after)) throw new Error('Role configuration changed after its plan was read')
        if (envBefore !== null && readFileSync(envFile, 'utf8') !== envBefore) throw new Error(`${envFile} changed after its plan was read`)
        if (envAfter !== envBefore) publishFile(envFile, envAfter)
        publish(after)
      },
      stop: () => runScript(role, 'role-stop.sh'), start: () => runScript(role, 'role-start.sh'), verify,
      restore: async () => {
        publish(before)
        if (envAfter !== envBefore) publishFile(envFile, envBefore)
        console.error('Previous authority restored before restarting the role.')
      },
    })
  } finally { closeSync(fd); unlinkSync(lock) }
}
