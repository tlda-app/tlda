import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync, realpathSync, mkdirSync, chmodSync, lstatSync } from 'node:fs'
import { join, dirname, basename, resolve, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { createConnection } from 'node:net'
import YAML from 'yaml'
import { voiceRouteReachesBridge } from './voice-route-probe.mjs'
import { requireTeachingOperation } from '../../shared/teaching-guard.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { cliEnvironment } from '../../server/lib/claude-cloud-executors.mjs'
import { assertPublicationCourseDeclarationsUnchanged, publicationCourseDeclaration } from '../../server/lib/classroom-publication-course.mjs'

const delay = ms => new Promise(done => setTimeout(done, ms))
const json = file => JSON.parse(readFileSync(file, 'utf8'))

// Resolve absent leaves through their nearest existing parent too, so a new
// directory reached through an alias cannot overlap another declared account.
function accountLocation(account) {
  let parent = resolve(account)
  const missing = []
  while (!existsSync(parent)) {
    if (isSymlink(parent)) throw new Error(`Claude account directory ${account} contains a dangling alias`)
    missing.unshift(basename(parent))
    parent = dirname(parent)
  }
  const existing = realpathSync(parent)
  if (!lstatSync(existing).isDirectory()) throw new Error(`Claude account directory ${account} must be a real directory`)
  return join(existing, ...missing)
}

// Only newly declared account contexts may enter the provider's login flow.
// Reuse the continuation executor's environment so a setup token inherited from
// an agent cannot make an unsigned account directory appear authenticated.
export function prepareNewCloudAccounts(config, names, { dryRun = false, environment = process.env,
  authorizeAccount, interactive = !!(process.stdin.isTTY && process.stdout.isTTY), run = execFileSync, log = console.log } = {}) {
  if (authorizeAccount !== undefined && !names.includes(authorizeAccount)) throw new Error('--authorize-cloud-account must name a newly declared cloud account machine')
  let authorized = false
  for (const name of names) {
    const account = config.cloudMachines[name].accountContext
    if (isSymlink(account)) throw new Error(`Claude account directory ${account} must not be a symlink`)
    if (existsSync(account) && lstatSync(account).uid !== process.getuid?.()) throw new Error(`Claude account directory ${account} is not owned by this operator`)
    const location = accountLocation(account)
    const others = [...Object.values(config.cloudMachines || {}).map(machine => machine.accountContext),
      ...(config.hostedEvents?.bindings || []).map(binding => binding.claudeCloud?.accountContext)]
      .filter(other => other && other !== account)
    if (others.some(other => accountLocation(other) === location)) throw new Error(`Claude account directory ${account} aliases an existing account; its credentials were left unchanged`)
    for (const file of ['.claude.json', '.credentials.json']) {
      if (isSymlink(join(account, file))) throw new Error(`Claude account file ${join(account, file)} must not be a symlink; its credentials were left unchanged`)
    }
    // Provider-created bootstrap files are valid preparation. An existing
    // credential/profile that no longer authenticates must not be replaced.
    let hasAccountProfile = false
    if (existsSync(join(account, '.claude.json'))) {
      try { hasAccountProfile = !!json(join(account, '.claude.json')).oauthAccount }
      catch { throw new Error(`Claude account profile in ${account} could not be read; its credentials were left unchanged`) }
    }
    const hasCredentials = existsSync(join(account, '.credentials.json'))
    const env = cliEnvironment(account, environment)
    const status = () => {
      let raw, exitCode = 0
      try { raw = run('claude', ['auth', 'status', '--json'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }) }
      catch (error) {
        if (error.status !== 1 || !error.stdout) {
          const outcome = Number.isInteger(error.status) ? `exit ${error.status}` : error.code === 'ENOENT' ? 'claude executable not found' : 'no completed CLI answer'
          throw new Error(`Claude account status could not be read for ${account} (${outcome}); no role settings or processes changed`)
        }
        exitCode = error.status
        raw = error.stdout
      }
      let value
      try { value = JSON.parse(String(raw)) } catch { /* report facts without private CLI output */ }
      if (typeof value?.loggedIn !== 'boolean' || value.configDirectory !== account) throw new Error(`Claude account status did not confirm configuration directory ${account}; no role settings or processes changed`)
      if (value.loggedIn && exitCode !== 0) throw new Error(`Claude account status reported a sign-in with exit ${exitCode} for ${account}; no role settings or processes changed`)
      if (value.loggedIn && (value.authMethod !== 'claude.ai' || typeof value.orgId !== 'string' || !value.orgId.trim())) throw new Error(`Claude account ${account} has a sign-in but did not confirm a native claude.ai organization; its credentials were left unchanged`)
      return value
    }
    let current = status()
    if (!current.loggedIn) {
      if (hasAccountProfile || hasCredentials) throw new Error(`Claude reports no native login for ${account}, but prior account state exists; it was not reauthorized or replaced`)
      log(`Cloud machine ${name} needs native Claude account authorization in ${account}; routine-fire and inference tokens do not provide this login.`)
      if (dryRun) continue
      if (authorizeAccount !== name) throw new Error(`Native Claude authorization for ${account} was not requested. Select --authorize-cloud-account ${name} on the same tlda config apply command; no role settings or processes changed`)
      if (!interactive) throw new Error(`Native Claude authorization for ${account} needs the owner's interactive session. Run the same tlda config apply command there; no role settings or processes changed`)
      log('Complete the provider browser sign-in using the intended account and workspace. Only this selected account directory is authorized for login.')
      try { run('claude', ['auth', 'login', '--claudeai'], { env, stdio: 'inherit' }) }
      catch { throw new Error(`Claude account authorization did not complete for ${account}; no role settings or processes changed`) }
      authorized = true
      current = status()
      if (!current.loggedIn) throw new Error(`Claude still reports no native login in ${account}; no role settings or processes changed`)
    }
    log(`Native Claude sign-in confirmed for ${name} in ${account}, organization ${current.orgId}; existing-session access still requires verification.`)
  }
  return authorized
}

export function macRoleConfigTarget(role, envName = 'testing') {
  if (envName === 'testing') return { name: 'testing', source: join(role, 'config/deployments/imac-testing/server.yaml'), installed: join(role, 'data/tlda-config/server.yaml'), origin: 'http://127.0.0.1:5176' }
  if (envName === 'preview-store') return { name: 'preview', source: join(role, 'config/deployments/imac-preview/server.yaml'), installed: join(role, 'data/preview-store/config/server.yaml'), origin: 'http://127.0.0.1:5179' }
  throw new Error('imac-role config apply supports only the testing and preview-store environments')
}

/** Parse shell `KEY=VALUE` / `export KEY=VALUE` assignments from `config/imac.env`. */
export function parseRoleEnv(text) {
  const values = {}
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (!match) continue
    const [, key, rest] = match
    let value = rest.trim()
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
      value = value.slice(1, -1)
    } else {
      value = value.replace(/\s+#.*$/, '').trim()
    }
    values[key] = value
  }
  return values
}

export function resolveRoleEnvironment(role, environment = {}) {
  const envFile = join(role, 'config/imac.env')
  const fallback = existsSync(envFile) ? parseRoleEnv(readFileSync(envFile, 'utf8')) : {}
  const resolved = { ...fallback }
  for (const [key, value] of Object.entries(environment || {})) {
    if (value !== undefined) resolved[key] = value
  }
  return resolved
}

/** Read the same existing listener declaration as role-start/role-stop. */
export function macRoleListeners(role) {
  const text = readFileSync(join(role, 'config/imac.env'), 'utf8')
  const matches = [...text.matchAll(/^\s*(?:export\s+)?IMAC_ROLE_LISTENERS=(.*)$/gm)]
  const declared = matches.at(-1)?.[1].replace(/["']/g, '').trim()
  const listeners = (declared || 'testing preview static executor voice').split(/\s+/)
  if (listeners.some(name => !['testing', 'preview', 'static', 'executor', 'voice'].includes(name))
    || new Set(listeners).size !== listeners.length) throw new Error('IMAC_ROLE_LISTENERS must name distinct supported listeners')
  return listeners
}

export function macRoleLoops(listeners) {
  return ['testing', 'preview', 'static', 'executor', 'preview-integration', 'voice'].filter(name =>
    listeners.includes(name === 'preview-integration' ? 'testing' : name))
}

export function assertMacRoleCheckout(role, runningRoot = fileURLToPath(new URL('../..', import.meta.url))) {
  const checkout = realpathSync(join(role, 'checkout'))
  if (realpathSync(runningRoot) !== checkout) throw new Error(`Role configuration must run from its canonical checkout ${checkout}; this CLI runs from ${realpathSync(runningRoot)}`)
  return checkout
}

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

// Add one isolated Claude account machine, or migrate ordinary Claude joins in
// two applies: add the machine, then remove its unchanged hosted binding.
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
    const { provider = 'claude', accountContext: account, launch } = newMachines[name]
    if (provider === 'claude') {
      if (!oldBindings.some(binding => binding.claudeCloud?.accountContext === account) && !launch) {
        throw new Error('A new Claude account addition requires its launch routine; an existing hosted account can migrate without one')
      }
      if (Object.values(newMachines).filter(machine => machine.accountContext === account).length !== 1) throw new Error('Claude account must name exactly one cloud machine')
      if (launch && Object.values(oldMachines).some(machine => machine.launch?.tokenEnv === launch.tokenEnv || machine.launch?.routineId === launch.routineId)) {
        throw new Error('A new Claude account must use its own launch routine and token variable')
      }
    }
  }
  for (const binding of removed) {
    if (!binding.claudeCloud || Object.values(newMachines).filter(machine => machine.accountContext === binding.claudeCloud.accountContext).length !== 1) throw new Error('Only a Claude binding with one configured account machine can be removed')
  }
  const launchChanged = addedMachines.filter(name => newMachines[name].launch)
  return { added: [], removed, addedMachines, ...(launchChanged.length ? { launchChanged } : {}) }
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
    const tokenEnv = newMachines[name].launch?.tokenEnv
    if (tokenEnv !== undefined && !LAUNCH_TOKEN_NAME.test(tokenEnv)) throw new Error(`cloudMachines.${name}.launch.tokenEnv must be TLDA_LAUNCH_TOKEN or TLDA_LAUNCH_TOKEN_<NAME>`)
  }
  return { added: [], launchChanged }
}

export function validateMacRoleConfigChange(before, after) {
  if (isDeepStrictEqual(before, after)) { validateServerConfigTopLevel(after); return { added: [] } }
  if (!isDeepStrictEqual(before.bootAtStartup, after.bootAtStartup)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { bootAtStartup: _oldBoot, ...oldRest } = before
    const { bootAtStartup: _newBoot, ...newRest } = after
    if (!isDeepStrictEqual(oldRest, newRest)) throw new Error('Boot daemon apply must preserve every unrelated role setting')
    return { added: [], bootChanged: true }
  }
  if (!isDeepStrictEqual(before.classroomPublicationManifest, after.classroomPublicationManifest)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { classroomPublicationManifest: _oldManifest, ...oldRest } = before
    const { classroomPublicationManifest: _newManifest, ...newRest } = after
    if (after.serverEntry !== 'classroom' || !isDeepStrictEqual(oldRest, newRest)) {
      throw new Error('Publication manifest apply requires the Classroom entry and must preserve every unrelated role setting')
    }
    return { added: [], publicationManifestChanged: true }
  }
  if (!isDeepStrictEqual(before.serverEntry, after.serverEntry)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { serverEntry: _oldEntry, ...oldRest } = before
    const { serverEntry: _newEntry, ...newRest } = after
    if (!isDeepStrictEqual(oldRest, newRest)) throw new Error('Server entry apply must preserve every unrelated role setting')
    return { added: [], serverEntryChanged: true }
  }
  if (!isDeepStrictEqual(before.deepgramDirectUrl, after.deepgramDirectUrl)) {
    validateServerConfigTopLevel(before); validateServerConfigTopLevel(after)
    const { deepgramDirectUrl: previousDirect, ...oldRest } = before
    const { deepgramDirectUrl: _nextDirect, ...newRest } = after
    // Setting it back is allowed in one shape only: a wss://<host>/voice route.
    // That the host is this role's own is not knowable from the file; the apply
    // proves it before changing anything (voiceRouteReachesBridge compares the
    // bridge instance behind this URL with the one behind deepgramBridgeUrl).
    // The Oct 27 clear (chat#9889639) put dictation on the app server's relay,
    // which "an app-server restart cuts".
    const nextDirect = after.deepgramDirectUrl
    if (!previousDirect && typeof nextDirect === 'string' && /^wss:\/\/[a-z0-9.-]+\/voice$/i.test(nextDirect)
      && before.deepgramBridgeUrl && isDeepStrictEqual(oldRest, newRest)) {
      return { added: [], voiceDirectSet: true }
    }
    if (!previousDirect || Object.hasOwn(after, 'deepgramDirectUrl') || !before.deepgramBridgeUrl
      || !isDeepStrictEqual(oldRest, newRest)) {
      throw new Error('Voice route apply may only remove the browser direct URL, or set it to a wss://<host>/voice route (proved at apply to reach this role\'s bridge), preserving the existing bridge and every unrelated setting')
    }
    return { added: [], voiceDirectCleared: true }
  }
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

// The role's boot-time LaunchDaemon: one per role root, labelled by the root's
// directory name, running the root's own role-start.sh as the role's user
// before any login. A LaunchDaemon, because a LaunchAgent waits for a login.
// One server.yaml declares it: testing's when the root owns testing, otherwise
// preview's, so a root owning both cannot hold two answers.
export const ROLE_BOOT_DIRECTORY = '/Library/LaunchDaemons'
const ROLE_BOOT_TEMPLATE = fileURLToPath(new URL('../../scripts/imac-role/role-boot.plist.in', import.meta.url))

export function roleBootLabel(role) {
  const name = basename(role)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`Role root ${role} has no name usable as a launchd label`)
  return `com.tlda.role-boot.${name}`
}

export function roleBootOwner(listeners) { return listeners.includes('testing') ? 'testing' : 'preview' }

const xml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export function renderRoleBootPlist({ role, user, home, template = readFileSync(ROLE_BOOT_TEMPLATE, 'utf8') }) {
  const values = { NAME: basename(role), USER: user, HOME: home, ROOT: role }
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) throw new Error(`Role boot daemon ${key} is not a usable value`)
  }
  if (user === 'root') throw new Error("Role boot daemon USER cannot be root; run tlda config apply as the role's user without sudo")
  roleBootLabel(role)
  const text = template.replace(/@(NAME|USER|HOME|ROOT)@/g, (_, key) => xml(values[key]))
  if (/@[A-Z]+@/.test(text)) throw new Error('Role boot daemon template has an unfilled placeholder')
  return text
}

// launchctl print-disabled lists overrides as `"label" => disabled|enabled`
// (`true|false` on older macOS). Absent means no override: the plist decides.
export function launchdOverride(output, label) {
  const line = String(output).split('\n').find(row => row.trim().startsWith(`"${label}"`))
  if (!line) return 'none'
  const value = line.split('=>')[1]?.trim()
  if (value === 'disabled' || value === 'true') return 'disabled'
  if (value === 'enabled' || value === 'false') return 'enabled'
  throw new Error(`launchctl print-disabled system reported ${JSON.stringify(line.trim())} for ${label}`)
}

const runText = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', ...options })

/** What this apply does to the boot daemon: add, update, remove or nothing. */
export function planRoleBoot({ role, target, listeners, config, user, home, directory = ROLE_BOOT_DIRECTORY, template, exec = runText }) {
  const declared = config.bootAtStartup
  const owner = roleBootOwner(listeners)
  const label = roleBootLabel(role)
  const path = join(directory, `${label}.plist`)
  if (declared !== undefined && target.name !== owner) {
    throw new Error(`bootAtStartup belongs to this root's ${owner} server.yaml, not ${target.name}'s; nothing changed`)
  }
  if (isSymlink(path)) throw new Error(`${path} is a symlink; nothing changed`)
  const current = existsSync(path) ? readFileSync(path, 'utf8') : null
  if (declared === undefined) return { action: 'none', declared, label, path, current, wanted: null, override: null }
  const wanted = declared ? renderRoleBootPlist({ role, user, home, template }) : null
  let override = null, overrideError = null
  if (declared) {
    try { override = launchdOverride(exec('launchctl', ['print-disabled', 'system']), label) }
    catch (error) { overrideError = error.message }
  }
  const action = declared
    ? current === null ? 'add' : current !== wanted || override === 'disabled' ? 'update' : overrideError ? 'unknown' : 'none'
    : current === null ? 'none' : 'remove'
  return { action, declared, label, path, current, wanted, override, overrideError }
}

export function describeRoleBootPlan(plan) {
  if (plan.declared === undefined) return `Boot daemon ${plan.path}: not declared (bootAtStartup absent); ${plan.current === null ? 'none installed' : 'installed copy left as it is'}.`
  const state = plan.overrideError ? `launchd enable state unreadable: ${plan.overrideError}` : plan.override ? `launchd override: ${plan.override}` : null
  const reason = plan.action === 'update'
    ? plan.current !== plan.wanted ? 'installed plist differs from the rendered one' : 'launchd reports it disabled' : null
  const verb = { add: 'Add', update: 'Update', remove: 'Remove', none: 'No change to', unknown: 'Cannot confirm' }[plan.action]
  return `${verb} boot daemon ${plan.path}${reason ? ` (${reason})` : ''}${state ? `; ${state}` : ''}.`
    + (plan.action === 'add' || plan.action === 'update' ? ' It runs role-start.sh at the next boot; nothing is started now.' : '')
}

// Owner-session sudo steps, each named in a failure. The plist is linted at a
// pending path before it replaces anything, and enabling it registers the job
// without loading or running it: the role's loops are already live.
export function assertRoleBootRunnable(plan, interactive) {
  if (plan.action === 'none') return
  if (plan.action === 'unknown') throw new Error(`Boot daemon ${plan.path} is installed as rendered, but its launchd enable state could not be read (${plan.overrideError}); nothing changed`)
  if (!interactive) throw new Error(`Changing boot daemon ${plan.path} (${plan.action}) needs sudo in the owner's interactive session; this process has no terminal on stdin and stdout. Run the same tlda config apply command there; nothing changed`)
}

export function installRoleBoot(plan, { exec = runText, scratch, interactive = !!(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
  if (plan.action === 'none') return null
  assertRoleBootRunnable(plan, interactive)
  const sudo = (step, args) => {
    try { return exec('sudo', args, { stdio: ['inherit', 'pipe', 'inherit'] }) }
    catch (error) { throw new Error(`${step} (sudo ${args.join(' ')}) failed: ${error.message}`) }
  }
  const current = () => {
    if (isSymlink(plan.path)) throw new Error(`${plan.path} is a symlink`)
    return existsSync(plan.path) ? readFileSync(plan.path, 'utf8') : null
  }
  if (current() !== plan.current) throw new Error(`${plan.path} changed after its plan was read; nothing changed`)
  const put = text => {
    const pending = join(scratch, `${plan.label}.plist`)
    writeFileSync(pending, text, { mode: 0o600 })
    const staged = `${plan.path}.apply-${process.pid}`
    sudo('stage plist', ['install', '-o', 'root', '-g', 'wheel', '-m', '0644', pending, staged])
    try { exec('plutil', ['-lint', staged]) }
    catch (error) { sudo('discard unlinted plist', ['rm', '-f', staged]); throw new Error(`plutil -lint ${staged} refused the rendered plist: ${error.message}`) }
    sudo('install plist', ['mv', '-f', staged, plan.path])
  }
  const verify = () => {
    if (plan.wanted === null) {
      if (existsSync(plan.path) || isSymlink(plan.path)) throw new Error(`${plan.path} is still present after removal`)
      return
    }
    if (current() !== plan.wanted) throw new Error(`${plan.path} does not read back as rendered`)
    const owner = exec('stat', ['-f', '%u:%g:%Lp', plan.path]).trim()
    if (owner !== '0:0:644') throw new Error(`${plan.path} is ${owner} (uid:gid:mode); wanted root:wheel 0644`)
    exec('plutil', ['-lint', plan.path])
    const override = launchdOverride(exec('launchctl', ['print-disabled', 'system']), plan.label)
    if (override !== 'enabled') throw new Error(`launchctl print-disabled system reports ${plan.label} as ${override}; wanted enabled`)
  }
  // An enable override cannot be withdrawn, only reversed; a prior `none`
  // stays `enabled`, which is what a plist without Disabled already means.
  const restore = () => {
    if (plan.current === null) sudo('remove new plist', ['rm', '-f', plan.path])
    else put(plan.current)
    if (plan.override === 'disabled') sudo('restore disabled override', ['launchctl', 'disable', `system/${plan.label}`])
    const restored = current()
    if (restored !== plan.current) throw new Error(`${plan.path} did not read back as its prior content`)
  }
  try {
    if (plan.wanted === null) sudo('remove plist', ['rm', '-f', plan.path])
    else {
      put(plan.wanted)
      sudo('enable job', ['launchctl', 'enable', `system/${plan.label}`])
    }
    verify()
  } catch (error) {
    try { restore() } catch (rollback) { throw new Error(`${error.message}; boot daemon rollback failed: ${rollback.message}`) }
    throw new Error(`${error.message}; prior boot daemon state restored`)
  }
  console.log(`  ${plan.wanted === null ? 'Removed' : 'Installed and enabled'} boot daemon ${plan.path}; verified${plan.wanted === null ? ' absent' : ' root:wheel 0644, lint clean, launchd enabled'}`)
  return { restore }
}

// A launch routine's fire token as the role holds it: one mode-600 file per
// variable under config/secrets, which role-start.sh gives to the testing
// server alone (not imac.env, which every role process inherits, the build
// executor among them). Values are never printed; errors name the variable.
const LAUNCH_TOKEN_NAME = /^TLDA_LAUNCH_TOKEN(?:_[A-Z0-9]+)*$/
export function checkLaunchToken(name, value) {
  if (typeof name !== 'string' || !LAUNCH_TOKEN_NAME.test(name)) throw new Error(`${name} is not a launch token variable (TLDA_LAUNCH_TOKEN or TLDA_LAUNCH_TOKEN_<NAME>)`)
  if (typeof value !== 'string' || !/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/.test(value)) throw new Error(`${name} in this apply's environment is not a routine fire token (sk-ant-oat01-…)`)
  return value
}

function isSymlink(path) { try { return lstatSync(path).isSymbolicLink() } catch { return false } }

// The secret files an apply will write, each with its prior content (null when
// absent), after refusing a symlinked or foreign-owned directory or file and a
// name the role environment already defines for another purpose.
export function planRoleSecrets(secretsDir, wanted, roleEnvText = '', uid = process.getuid?.()) {
  const owned = (path, stat) => { if (uid !== undefined && stat.uid !== uid) throw new Error(`${path} is not owned by this user`) }
  if (existsSync(secretsDir) || isSymlink(secretsDir)) {
    const stat = lstatSync(secretsDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${secretsDir} must be a real directory, not a symlink or file`)
    owned(secretsDir, stat)
  }
  return wanted.map(({ name, value }) => {
    checkLaunchToken(name, value)
    if (new RegExp(`^\\s*(?:export\\s+)?${name}=`, 'm').test(roleEnvText)) throw new Error(`${name} is already set in the role environment (imac.env); it cannot also be a launch token file`)
    const target = join(secretsDir, name)
    let prior = null
    if (existsSync(target) || isSymlink(target)) {
      const stat = lstatSync(target)
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${target} must be a regular file, not a symlink`)
      owned(target, stat)
      prior = readFileSync(target, 'utf8')
    }
    return { target, name, value, prior }
  })
}

function writePrivate(target, text) {
  const pending = `${target}.apply-${process.pid}`
  writeFileSync(pending, text, { mode: 0o600, flag: 'wx' })
  try {
    chmodSync(pending, 0o600)
    renameSync(pending, target)
  } finally { if (existsSync(pending)) unlinkSync(pending) }
}

// Every planned file written mode 600 (even when its bytes are unchanged) in a
// mode-700 directory, then read back. A failure part way restores what was
// written before it and reports by name.
export function installRoleSecrets(secretsDir, plan, uid = process.getuid?.()) {
  if (!plan.length) return
  // Checked again here, not only at planning: a directory or file swapped for
  // a symlink after the plan must not redirect the write or the chmod.
  const realDirectory = () => {
    const stat = lstatSync(secretsDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${secretsDir} must be a real directory, not a symlink or file`)
    if (uid !== undefined && stat.uid !== uid) throw new Error(`${secretsDir} is not owned by this user`)
  }
  if (!isSymlink(secretsDir)) mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  realDirectory()
  chmodSync(secretsDir, 0o700)
  const written = []
  try {
    for (const secret of plan) {
      realDirectory()
      if (isSymlink(secret.target)) throw new Error(`${secret.target} must be a regular file, not a symlink`)
      const current = existsSync(secret.target) ? readFileSync(secret.target, 'utf8') : null
      if (current !== secret.prior) throw new Error(`${secret.target} changed after its plan was read`)
      writePrivate(secret.target, secret.value)
      written.push(secret)
      const stat = lstatSync(secret.target)
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || readFileSync(secret.target, 'utf8') !== secret.value) throw new Error(`${secret.name} did not read back as written`)
    }
  } catch (error) {
    try { restoreRoleSecrets(written) } catch (rollback) { throw new Error(`${error.message}; secret rollback failed: ${rollback.message}`) }
    throw error
  }
  for (const secret of plan) console.log(`  Installed ${secret.name}: read back, mode 600`)
}

// The apply's install step: secrets and the configuration land together or not
// at all. A failed configuration publish takes the secrets back before the
// failure is reported.
export function installRoleConfiguration(secretsDir, plan, publishConfiguration) {
  installRoleSecrets(secretsDir, plan)
  try { publishConfiguration() } catch (error) {
    try { restoreRoleSecrets(plan) } catch (rollback) { throw new Error(`${error.message}; ${rollback.message}`) }
    throw error
  }
}

// Each file back to its prior content, or removed when it had none, but only
// if it still holds what this apply wrote; a file changed since is left as it
// is and named.
export function restoreRoleSecrets(plan) {
  const changed = []
  for (const secret of plan) {
    const current = existsSync(secret.target) && !isSymlink(secret.target) ? readFileSync(secret.target, 'utf8') : null
    if (current !== secret.value) { changed.push(secret.name); continue }
    if (secret.prior === null) unlinkSync(secret.target)
    else writePrivate(secret.target, secret.prior)
  }
  if (changed.length) throw new Error(`not restored because they changed after this apply wrote them: ${changed.join(', ')}`)
}

// Why the declared and installed broker sections differ, by field name only:
// a value may be anything, including a misplaced secret. Null when equal.
// What is wrong with the selected server's broker after an apply, or null. A
// configured broker must be `up` in its health: the server logged in and
// started the daemon link. Without a broker section the server reports `off`.
export function brokerHealthProblem(config, health, name = 'testing') {
  const wanted = config?.broker ? 'up' : 'off'
  return health?.broker === wanted ? null : `${name} server reports broker=${JSON.stringify(health?.broker ?? null)}; wanted "${wanted}"`
}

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

class RoleBrokerDrainRefused extends Error {}

export async function transitionMacRoleConfig({ install, stop, start, verify, restore, losesBroker = () => false, drain = async () => {} }) {
  const stopForTransition = async rollback => {
    if (losesBroker(rollback)) {
      try {
        await stop({ keepBroker: true })
        await drain()
      }
      catch (error) { throw new RoleBrokerDrainRefused(error.message) }
    }
    await stop()
  }
  const resumeKeepingBrokers = async rollback => {
    await start({ keepBroker: true })
    await verify(rollback, { keepBroker: true })
  }
  await install()
  try {
    await stopForTransition(false)
    await start()
    await verify(false)
  } catch (error) {
    if (error instanceof RoleBrokerDrainRefused) {
      try {
        await restore()
        await resumeKeepingBrokers(true)
      } catch (recovery) {
        throw new Error(`Broker removal refused: ${error.message}; brokers kept running; previous configuration recovery failed: ${recovery.message}`)
      }
      throw new Error(`Broker removal refused: ${error.message}; previous role configuration restored and verified with brokers kept running`)
    }
    try {
      await stopForTransition(true)
      await restore()
      await start()
      await verify(true)
    } catch (rollback) {
      if (rollback instanceof RoleBrokerDrainRefused) {
        try { await resumeKeepingBrokers(false) }
        catch (recovery) {
          throw new Error(`${error.message}; role configuration rollback refused: ${rollback.message}; candidate configuration and brokers retained; candidate writers could not be verified: ${recovery.message}`)
        }
        throw new Error(`${error.message}; role configuration rollback refused: ${rollback.message}; candidate configuration retained, writers verified and brokers kept running`)
      }
      throw new Error(`${error.message}; role configuration rollback failed: ${rollback.message}`)
    }
    throw new Error(`${error.message}; previous role configuration restored and verified`)
  }
}

// A role script runs without any launch token the apply was given: the
// launcher hands the testing server its token from the secrets file, and
// nothing else in the role may inherit it from here.
export function runScript(role, name, environment = process.env, args = []) {
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => !key.startsWith('TLDA_LAUNCH_TOKEN')))
  return new Promise((accept, reject) => {
    const child = spawn('/bin/sh', [join(role, 'bin', name), ...args], { stdio: 'inherit', env })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? accept() : reject(new Error(`${name} exited ${code ?? signal}`)))
  })
}

function pids(role, listeners) {
  const brokerLoops = ['testing', 'preview-store'].filter(envName => listeners.includes(envName === 'testing' ? 'testing' : 'preview')).flatMap(envName => {
    const target = macRoleConfigTarget(role, envName)
    const config = YAML.parse(readFileSync(target.source, 'utf8'))
    return config?.broker && !(envName === 'preview-store' && config.serverEntry === 'classroom') ? [envName === 'testing' ? 'broker' : 'preview-broker'] : []
  })
  return Object.fromEntries([...macRoleLoops(listeners), ...brokerLoops].flatMap(name => ['', '.child'].map(suffix => {
    const file = join(role, 'run', `${name}${suffix}.pid`)
    const pid = existsSync(file) ? Number(readFileSync(file, 'utf8').split('\n')[0]) : null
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

async function verifyBindings(origin, config, environment, requestJSON = fetchJSON) {
  for (const binding of config.hostedEvents?.bindings || []) {
    const version = '2026-07-28', name = 'hosted_binding'
    const result = await requestJSON(origin + '/mcp/hosted', { method: 'POST', headers: {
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

export async function verifyRole(role, sha, configs, environment, priorPids = null, {
  keepBroker = false, readPids = pids, readProcess = execFileSync, requestJSON = fetchJSON, request = fetch,
} = {}) {
  const listeners = macRoleListeners(role)
  const ownedConfigs = ['testing', 'preview-store'].filter(envName => listeners.includes(envName === 'testing' ? 'testing' : 'preview')).map(envName => {
    const target = macRoleConfigTarget(role, envName)
    return configs.find(([origin]) => origin === target.origin) || [target.origin, YAML.parse(readFileSync(target.source, 'utf8'))]
  })
  const previewConfig = ownedConfigs.find(([origin]) => origin === 'http://127.0.0.1:5179')?.[1]
  const classroom = previewConfig?.serverEntry === 'classroom'
  const current = readPids(role, listeners)
  for (const [name, pid] of Object.entries(current)) {
    if (priorPids?.[name] === pid && !(keepBroker && /^(?:preview-)?broker(?:\.|$)/.test(name))) throw new Error(`${name} still has old pid ${pid}`)
    const command = readProcess('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim()
    const expected = /^(?:preview-)?broker(?:\.|$)/.test(name) ? 'nats-server'
      : name.startsWith('testing') ? 'unified-server.mjs'
      : name.startsWith('preview.') || name === 'preview' ? (classroom ? 'classroom-server.mjs' : 'unified-server.mjs')
      : name.startsWith('preview-integration') ? 'preview-integration-watch.mjs'
      : name.startsWith('static') ? 'serve-static-dir.mjs' : name.startsWith('executor') ? 'build-executor.mjs' : 'deepgram-sdk-bridge.mjs'
    if (!command.includes(expected)) throw new Error(`${name} pid ${pid} runs an unexpected command: ${command}`)
    if (expected === 'nats-server' && !command.includes(join(role, 'data', name.replace(/\.child$/, ''), 'nats-server.conf'))) {
      throw new Error(`${name} pid ${pid} does not name its own broker configuration`)
    }
  }
  const cfg = json(join(role, 'config/deploy.json'))
  for (const [localOrigin, config] of ownedConfigs) {
    const publicOrigin = localOrigin === 'http://127.0.0.1:5176' ? cfg.testingOrigin : cfg.previewOrigin
    if (typeof publicOrigin !== 'string' || !publicOrigin) throw new Error(`Role deployment has no public origin for ${localOrigin}`)
    for (const origin of new Set([localOrigin, publicOrigin])) {
      const info = await requestJSON(origin + '/api/build-info')
      if (info.gitSha !== sha || info.branch !== 'main') throw new Error(`${origin} serves ${info.gitSha} on ${info.branch}; expected main ${sha}`)
      const health = await requestJSON(origin + '/api/health')
      const selectedClassroom = localOrigin === 'http://127.0.0.1:5179' && config.serverEntry === 'classroom'
      if (selectedClassroom
        ? info.service !== 'classroom' || health.service !== 'classroom' || health.status !== 'ok'
        : health.ok !== true || health.store !== 'up') throw new Error(`${origin} store is not healthy`)
      if (!selectedClassroom) {
        const problem = brokerHealthProblem(config, health, localOrigin === 'http://127.0.0.1:5176' ? 'testing' : 'preview')
        if (problem) throw new Error(`${origin}: ${problem}`)
      }
    }
  }
  if (listeners.includes('executor')) {
    const executor = await requestJSON('http://127.0.0.1:7711/health')
    if (executor.ok !== true || executor.revision !== sha) throw new Error(`Executor is not healthy at ${sha}`)
  }
  if (listeners.includes('static')) {
    const staticResponse = await request('http://127.0.0.1:5180/', { signal: AbortSignal.timeout(5000) })
    await staticResponse.body?.cancel()
    if (!staticResponse.ok) throw new Error(`Static reader returned HTTP ${staticResponse.status}`)
  }
  if (listeners.includes('voice')) {
    await new Promise((accept, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: 8180 })
      socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('Voice port 8180 timed out')) })
      socket.once('error', reject)
      socket.once('connect', () => { socket.destroy(); accept() })
    })
  }
  for (const [origin, config] of configs) {
    const target = macRoleConfigTarget(role, origin === 'http://127.0.0.1:5176' ? 'testing' : 'preview-store')
    if (!listeners.includes(target.name)) throw new Error(`Selected configuration is outside this role's ${listeners.join(', ')} listeners`)
    // bootAtStartup is the apply's, not the server's: a boot-only apply restarts
    // nothing, so the installed copy gains it only at the next role start.
    const { bootAtStartup: _installedBoot, ...installedConfig } = YAML.parse(readFileSync(target.installed, 'utf8'))
    const { bootAtStartup: _requestedBoot, ...requestedConfig } = config
    if (!isDeepStrictEqual(installedConfig, requestedConfig)) throw new Error(`Installed ${target.name} role configuration differs from the requested configuration`)
    if (config.serverEntry !== 'classroom') await verifyBindings(origin, config, resolveRoleEnvironment(role, environment), requestJSON)
  }
  console.log(`Verified role listeners ${listeners.join(', ')}, their loops and configured services at ${sha}`)
  return current
}

export async function applyMacRoleConfig({ role, envName = 'testing', file, dryRun, applyLog, environment = process.env, teaching = {}, authorizeAccount, readGit = null,
  publicationBaseline, expectedPublicationBaseline, operations = { requireTeachingOperation, verifyRole, runScript, voiceRouteReachesBridge },
  boot: { directory: bootDirectory = ROLE_BOOT_DIRECTORY, exec: bootExec = runText, user = userInfo().username, home = homedir(),
    interactive = !!(process.stdin.isTTY && process.stdout.isTTY) } = {} }) {
  const target = macRoleConfigTarget(role, envName)
  if (!dryRun) await operations.requireTeachingOperation('config-apply', teaching)
  const checkout = assertMacRoleCheckout(role)
  const listeners = macRoleListeners(role)
  if (!listeners.includes(target.name)) throw new Error(`Selected role does not own the ${target.name} listener; nothing changed`)
  const git = readGit || (args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim())
  if (git(['symbolic-ref', '--short', 'HEAD']) !== 'main') throw new Error('Role checkout must be on main')
  const sha = git(['rev-parse', 'HEAD'])
  if (existsSync(join(role, 'run/deploy.json'))) throw new Error('An unresolved role deployment prevents config apply')
  for (const script of ['role-stop.sh', 'role-start.sh', 'role-ports.sh']) {
    if (!existsSync(join(role, 'bin', script))) throw new Error(`Installed role script is missing: ${script}`)
  }
  const { source, installed } = target
  const before = readFileSync(source, 'utf8'), after = file ? readFileSync(file, 'utf8') : before
  const oldConfig = YAML.parse(before), newConfig = YAML.parse(after)
  const { added, removed = [], addedMachines = [], launchChanged = [], diskHealthChanged = false, ownerLabelEnrollmentChanged = false, brokerChanged = false, bootChanged = false, voiceDirectCleared = false, voiceDirectSet = false, serverEntryChanged = false, publicationManifestChanged = false } = validateMacRoleConfigChange(oldConfig, newConfig)
  if (serverEntryChanged && target.name !== 'preview') throw new Error('Server entry apply is limited to the existing preview role; testing keeps its unified entry')
  if (publicationManifestChanged && target.name !== 'preview') throw new Error('Publication manifest apply is limited to the existing preview role')
  const checkPublicationAssociation = () => {
    // Withdrawing this optional input removes its derived permission; it does
    // not delete the installed publication declaration or retained room history.
    if (publicationManifestChanged && oldConfig.classroomPublicationManifest
      && newConfig.classroomPublicationManifest) {
      assertPublicationCourseDeclarationsUnchanged(oldConfig.classroomPublicationManifest, newConfig.classroomPublicationManifest)
    }
    if (publicationManifestChanged && !oldConfig.classroomPublicationManifest
      && newConfig.classroomPublicationManifest) {
      if (typeof publicationBaseline !== 'string' || !isAbsolute(publicationBaseline) || /[\0\r\n]/.test(publicationBaseline)) {
        throw new Error('Enabling the publication input requires --publication-baseline <absolute existing local manifest> and --expect-publication-baseline <sha256>')
      }
      if (typeof expectedPublicationBaseline !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedPublicationBaseline)) {
        throw new Error('--expect-publication-baseline must be the reviewed baseline SHA-256')
      }
      // The shared comparator permits an absent current declaration, so this
      // explicit baseline read/hash/declaration validation must precede admission
      // and must not be omitted.
      const bytes = readFileSync(publicationBaseline)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      if (sha256 !== expectedPublicationBaseline.toLowerCase()) throw new Error(`Publication baseline ${publicationBaseline} has SHA-256 ${sha256}; expected ${expectedPublicationBaseline}. Nothing changed.`)
      let manifest
      try { manifest = JSON.parse(bytes) }
      catch (error) { throw new Error(`Publication baseline ${publicationBaseline} is not valid JSON: ${error.message}`, { cause: error }) }
      const document = Object.keys(manifest?.documents || {})[0]
      const declaration = publicationCourseDeclaration(publicationBaseline, document)
      if (!declaration.courseId) throw new Error(`Publication baseline ${publicationBaseline} is invalid: ${declaration.reason}`)
      assertPublicationCourseDeclarationsUnchanged(publicationBaseline, newConfig.classroomPublicationManifest)
      if (!readFileSync(publicationBaseline).equals(bytes)) throw new Error('Publication baseline changed during admission; nothing changed')
      // This pins reviewed bytes, not provenance. The actual publication and
      // retained history must be reviewed before choosing this baseline.
      return { path: publicationBaseline, sha256 }
    }
    return null
  }
  const baseline = checkPublicationAssociation()
  // A launch routine's fire token, taken from this apply's own environment, is
  // written to its own secret file; each file's prior content (or absence) is
  // held in memory for rollback.
  const secretsDir = join(role, 'config/secrets')
  const secrets = planRoleSecrets(secretsDir,
    launchChanged.map(name => newConfig.cloudMachines[name].launch).filter(Boolean).map(launch => ({ name: launch.tokenEnv, value: environment[launch.tokenEnv] })),
    launchChanged.length ? readFileSync(join(role, 'config/imac.env'), 'utf8') : '')
  const liveConfig = YAML.parse(readFileSync(installed, 'utf8'))
  if (!isDeepStrictEqual(liveConfig.serverEntry, oldConfig.serverEntry)) throw new Error('Declared and installed server entries differ before apply')
  if (!isDeepStrictEqual(liveConfig.classroomPublicationManifest, oldConfig.classroomPublicationManifest)) throw new Error('Declared and installed publication manifest paths differ before apply')
  if (!isDeepStrictEqual(liveConfig.hostedEvents, oldConfig.hostedEvents)) throw new Error('Declared and installed hosted bindings differ before apply')
  if (!isDeepStrictEqual(liveConfig.cloudMachines, oldConfig.cloudMachines)) throw new Error('Declared and installed cloud machines differ before apply')
  if (!isDeepStrictEqual(liveConfig.diskHealth, oldConfig.diskHealth)) throw new Error('Declared and installed disk health settings differ before apply')
  if ((voiceDirectCleared || voiceDirectSet) && (liveConfig.deepgramBridgeUrl !== oldConfig.deepgramBridgeUrl || liveConfig.deepgramDirectUrl !== oldConfig.deepgramDirectUrl)) {
    throw new Error('Declared and installed voice route settings differ before apply')
  }
  const brokerDrift = brokerSettingsDrift(oldConfig.broker, liveConfig.broker)
  if (brokerDrift) throw new Error(brokerDrift)
  const bootPlan = planRoleBoot({ role, target, listeners, config: newConfig, user, home, directory: bootDirectory, exec: bootExec })
  const beforeConfigs = [[target.origin, oldConfig]]
  const afterConfigs = [[target.origin, newConfig]]
  const roleEnvironment = resolveRoleEnvironment(role, environment)
  for (const binding of newConfig.hostedEvents?.bindings || []) {
    if (typeof roleEnvironment[binding.tokenEnv] !== 'string' || roleEnvironment[binding.tokenEnv].length < 32) throw new Error(`Required role credential is absent: ${binding.tokenEnv}`)
  }
  const rows = !isDeepStrictEqual(oldConfig, newConfig) ? [{ source, installed, before, after }] : []
  for (const name of launchChanged) {
    const launch = newConfig.cloudMachines[name].launch
    console.log(launch
      ? `  Set cloud machine ${name} launch routine ${launch.routineId}; install ${launch.tokenEnv} from this apply's environment as ${join(secretsDir, launch.tokenEnv)}, given to the testing server only (value not shown)`
      : `  Remove cloud machine ${name} launch routine; launches through it are refused. Its token file stays under ${secretsDir}.`)
  }
  console.log(`Role: ${role}; environment: ${envName}; revision: ${sha}; changed configuration files: ${rows.length}`)
  for (const row of rows) console.log(`  ${row.source} -> ${row.installed}`)
  if (diskHealthChanged) console.log('  Change disk health settings only; thresholds and recipients remain fixed by the installed schema.')
  if (brokerChanged) console.log(`  Change broker settings only (${newConfig.broker ? 'set' : 'removed'}). Restart and verify the declared broker and server using the existing password in config/secrets/${newConfig.broker?.passwordEnv || 'TLDA_BROKER_PASSWORD'}; no password is changed.`)
  if (ownerLabelEnrollmentChanged) console.log('  Change owner-controlled label policy only. Labels are unverified: the same bearer can select other labels or use a fresh label after revocation while capacity remains.')
  if (voiceDirectCleared) console.log('  Remove the browser direct voice URL only; retain the configured bridge and use the authenticated same-origin relay. An app restart interrupts that relay.')
  if (voiceDirectSet) console.log(`  Set the browser direct voice URL to ${newConfig.deepgramDirectUrl} only: the role's own bridge behind its own /voice route, so an app restart no longer interrupts dictation. The configured bridge is retained.`)
  if (serverEntryChanged) console.log(`  Select ${newConfig.serverEntry || 'unified'} for the existing preview server only; retain its existing database, files, rooms and origin.`)
  if (publicationManifestChanged) console.log(`  Set the existing Preview Classroom publication manifest input to ${newConfig.classroomPublicationManifest || '(absent)'}; no publication or association record is changed.`)
  if (baseline) console.log(`  Reviewed publication baseline: ${baseline.path}; verified SHA-256 ${baseline.sha256}. The hash pins reviewed bytes, not provenance or permission to reassign history.`)
  for (const binding of newConfig.hostedEvents?.bindings || []) {
    if (binding.openaiCloud && !oldConfig.hostedEvents?.bindings.find(row => row.recipientId === binding.recipientId)?.openaiCloud) console.log(`  Configure OpenAI conversation for ${binding.recipientId}`)
  }
  for (const binding of added) console.log(`  Add hosted binding ${binding.recipientId} / ${binding.hostedThreadId}; credential variable ${binding.tokenEnv}`)
  for (const name of addedMachines) {
    const provider = newConfig.cloudMachines[name].provider || 'claude'
    console.log(provider === 'muse'
      ? `  Add cloud machine ${name} (provider: muse)`
      : `  Add cloud machine ${name} for its isolated Claude account`)
  }
  for (const binding of removed) console.log(`  Remove hosted binding ${binding.recipientId} / ${binding.hostedThreadId}; its native cloud join must already be verified`)
  console.log(describeRoleBootPlan(bootPlan))
  if (bootChanged) console.log(`  Change the boot daemon declaration only (bootAtStartup ${newConfig.bootAtStartup ?? 'absent'}); the server does not read it, so no role loop restarts.`)
  console.log(bootChanged || !rows.length
    ? `Restart scope in ${role}: none.${bootPlan.action === 'none' ? ' No launchd or network changes.' : ' No network changes.'}`
    : `Restart scope in ${role}: ${macRoleLoops(listeners).join(', ')} and their declared brokers.${bootPlan.action === 'none' ? ' No launchd or network changes.' : ' No network changes.'}`)
  if (dryRun && bootPlan.wanted !== null && applyLog) {
    const rendered = join(applyLog.directory, `${applyLog.id}-${bootPlan.label}.plist`)
    writeFileSync(rendered, bootPlan.wanted, { mode: 0o600, flag: 'wx' })
    console.log(`Rendered boot daemon: ${rendered}`)
  }
  const newAccounts = addedMachines.filter(name => {
    const machine = newConfig.cloudMachines[name]
    if ((machine.provider || 'claude') !== 'claude') return false
    const account = machine.accountContext
    return !Object.values(oldConfig.cloudMachines || {}).some(m => m.accountContext === account)
      && !oldConfig.hostedEvents?.bindings?.some(binding => binding.claudeCloud?.accountContext === account)
  })
  const authorized = prepareNewCloudAccounts(newConfig, newAccounts, { dryRun, environment, authorizeAccount })
  if (dryRun) { console.log(`Dry run: no configuration files, processes${bootPlan.action === 'none' ? '' : ', launchd jobs'} or ${bootPlan.path} changed.`); return }
  assertRoleBootRunnable(bootPlan, interactive)
  if (authorized) {
    // Browser consent can take time. Recheck the disruption guard and the
    // exact prepared source before taking a lock or changing role authority.
    await operations.requireTeachingOperation('config-apply', teaching)
    if (git(['rev-parse', 'HEAD']) !== sha || readFileSync(source, 'utf8') !== before || (file && readFileSync(file, 'utf8') !== after)) throw new Error('Role source changed during Claude authorization; rerun config apply. No role settings or processes changed')
  }
  const lock = join(role, 'run/config-apply.lock')
  const fd = openSync(lock, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    if (existsSync(join(role, 'run/deploy.json'))) throw new Error('A role deployment started before config apply acquired its lock')
    const previous = await operations.verifyRole(role, sha, beforeConfigs, environment)
    if (bootPlan.action !== 'none' && bootPlan.current !== null) {
      const prior = join(applyLog.directory, `${applyLog.id}-${bootPlan.label}-prior.plist`)
      writeFileSync(prior, bootPlan.current, { mode: 0o600, flag: 'wx' })
      console.log(`Prior boot daemon retained: ${prior}`)
    }
    const boot = installRoleBoot(bootPlan, { exec: bootExec, scratch: applyLog?.directory, interactive })
    try { await applyRoleRows(previous) }
    catch (error) {
      if (!boot) throw error
      try { boot.restore() } catch (rollback) { throw new Error(`${error.message}; boot daemon rollback failed: ${rollback.message}`) }
      throw new Error(`${error.message}; boot daemon restored to its prior state`)
    }
  } finally { closeSync(fd); unlinkSync(lock) }
  async function applyRoleRows(previous) {
    if (!rows.length) return
    // The direct URL is set only once its route answers from the bridge: the
    // serve entry is published first (role-serve.sh, idempotent and additive)
    // and probed, so a route that still reaches the app changes nothing else.
    if (voiceDirectSet) {
      try {
        await operations.runScript(role, 'role-serve.sh', environment)
      } catch (error) {
        throw new Error(`Publishing the role's serve routes (role-serve.sh) failed: ${error.message}. No configuration was changed.`)
      }
      try {
        await operations.voiceRouteReachesBridge(newConfig.deepgramDirectUrl, oldConfig.deepgramBridgeUrl)
      } catch (error) {
        throw new Error(`${error.message}. role-serve.sh had already published the role's tailnet serve routes (idempotent, tailnet-only); no configuration was changed.`)
      }
    }
    // Prior secret files are held in memory for rollback, never in the apply
    // log, because they are credentials.
    const retained = join(applyLog.directory, `${applyLog.id}-role-prior.json`)
    writeFileSync(retained, JSON.stringify(rows), { mode: 0o600, flag: 'wx' })
    console.log(`Prior configuration retained: ${retained}`)
    const publishFile = (target, text) => {
      const pending = target + `.apply-${process.pid}`
      writeFileSync(pending, text, { mode: 0o600, flag: 'wx' })
      renameSync(pending, target)
    }
    const publish = text => publishFile(source, text)
    const verify = async (rollback, options) => {
      const deadline = Date.now() + 60000
      let last
      do {
        try { await operations.verifyRole(role, sha, rollback ? beforeConfigs : afterConfigs, environment, previous, options); return }
        catch (error) { last = error; console.error(`Role verification: ${error.message}`) }
        await delay(500)
      } while (Date.now() < deadline)
      throw last
    }
    if (bootChanged) {
      if (readFileSync(source, 'utf8') !== before || (file && readFileSync(file, 'utf8') !== after)) throw new Error('Role configuration changed after its plan was read')
      publish(after)
      console.log(`  Published ${source}; it reaches the installed copy at the next role start. Role loops left running.`)
      return
    }
    await transitionMacRoleConfig({
      install: async () => {
        if (readFileSync(source, 'utf8') !== before || (file && readFileSync(file, 'utf8') !== after)) throw new Error('Role configuration changed after its plan was read')
        const acceptedBaseline = checkPublicationAssociation()
        if (acceptedBaseline) writeFileSync(join(applyLog.directory, `${applyLog.id}-publication-baseline.json`), JSON.stringify(acceptedBaseline), { mode: 0o600, flag: 'wx' })
        installRoleConfiguration(secretsDir, secrets, () => publish(after))
      },
      stop: ({ keepBroker = false } = {}) => operations.runScript(role, 'role-stop.sh', environment, keepBroker ? ['--keep-broker'] : []),
      start: ({ keepBroker = false } = {}) => operations.runScript(role, 'role-start.sh', environment, keepBroker ? ['--keep-broker'] : []),
      losesBroker: rollback => {
        const activeBroker = config => Boolean(config.broker && !(target.name === 'preview' && config.serverEntry === 'classroom'))
        return rollback ? activeBroker(newConfig) && !activeBroker(oldConfig) : activeBroker(oldConfig) && !activeBroker(newConfig)
      },
      drain: () => operations.runScript(role, 'role-broker-drain.sh', environment), verify,
      restore: async () => {
        publish(before)
        restoreRoleSecrets(secrets)
        console.error('Previous authority restored before restarting the role.')
      },
    })
  }
}
