import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { CONFIG_DIR } from './config.mjs'
import { activeTeachingWindow, validateTeachingWindows } from './teaching-window.mjs'

const SERVER_YAML = join(CONFIG_DIR, 'server.yaml')

/**
 * The `quietWindows` setting of this machine's server.yaml, read on its own:
 * `{ setting, warning }`. Only that key decides anything; the rest of the file
 * is never validated here, so a mistake elsewhere refuses nothing. No file, no
 * key, or a key that does not load all mean no windows. A key that does not
 * load comes back with a warning naming the file, the key and the error.
 */
export function readQuietWindows() {
  if (!existsSync(SERVER_YAML)) return { setting: null }
  let document
  try { document = parseYaml(readFileSync(SERVER_YAML, 'utf8')) } catch (error) {
    // The whole file, not the key: nothing in it can be read.
    return { setting: null, warning: `quiet windows are off: ${SERVER_YAML} does not parse as YAML (${String(error.message).split('\n')[0].trim()}), so its quietWindows key cannot be read; nothing is refused until it parses` }
  }
  try {
    const value = document && typeof document === 'object' ? document.quietWindows : undefined
    if (value === undefined || value === null) return { setting: null }
    return { setting: validateTeachingWindows(value, SERVER_YAML) }
  } catch (error) {
    return { setting: null, warning: `quiet windows are off: key quietWindows in ${SERVER_YAML} does not load (${error.message}); nothing is refused until it does` }
  }
}

/** The configured windows, or null; see readQuietWindows. */
export function configuredTeachingWindows() {
  return readQuietWindows().setting
}

function describe(window) {
  return `${window.days.join(', ')} ${window.start}-${window.end} (${window.timeZone})`
}

// An operation as the person who asked for it would name it. The operation
// itself, as the guard logs it, is unchanged.
const OPERATION_PHRASES = {
  relink: target => `Linking ${target || 'the project'} to its source`,
  rebuild: target => `Rebuilding ${target || 'the project'}`,
  'config-apply': target => `tlda config apply${target ? ` (${target})` : ''}`,
  unknown: target => `A source change${target ? ` to ${target}` : ''} that names no operation`,
}
function operationPhrase(operation, target) {
  return OPERATION_PHRASES[operation]?.(target) ?? `${operation}${target ? ` of ${target}` : ''}`
}

/** `now` as the window's own zone shows it, e.g. "Tue 10:42 (America/New_York)". */
function localInstant(now, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]))
  return `${parts.weekday} ${parts.hour}:${parts.minute} (${timeZone})`
}

/**
 * Refuses `operation` while the time is inside a configured quiet window,
 * unless `override` is true. `messageId` is accepted from older senders and
 * ignored. `windows` and `now` are for tests; by default the setting is read
 * from server.yaml at the time of the call.
 */
export async function requireTeachingOperation(operation, { override = false, target = '', windows, now = new Date() } = {}) {
  const log = verdict => console.warn(`${now.toISOString()} quiet-window guard operation=${operation} target=${JSON.stringify(target)} ${verdict}`)
  let window, warning
  try {
    if (typeof override !== 'boolean') throw new Error('the quiet-window override must be true or false')
    let setting = windows
    if (windows === undefined) ({ setting, warning } = readQuietWindows())
    window = activeTeachingWindow(setting, now)
  } catch (error) {
    log(`REFUSED: ${error.message}`)
    throw Object.assign(error, { code: 'ERR_TEACHING_WINDOW', status: 423 })
  }
  if (!window) {
    const receipt = warning ? `allowed: ${warning}` : 'allowed: not inside a quiet window'
    log(receipt)
    return receipt
  }
  const at = `at ${localInstant(now, window.timeZone)}, evaluated ${now.toISOString()}`
  if (override) {
    const receipt = `allowed by the quiet-window override, ${at}, inside the quiet window ${describe(window)}`
    log(receipt)
    return receipt
  }
  const error = new Error(`${operationPhrase(operation, target)} was refused: ${at}, it is inside the quiet window ${describe(window)} set in quietWindows of ${SERVER_YAML}. Nothing was changed. To run it anyway, pass the quiet-window override (tlda: --quiet-window-override; HTTP: X-Tlda-Quiet-Window-Override: true).`)
  log(`REFUSED: ${error.message}`)
  throw Object.assign(error, { code: 'ERR_TEACHING_WINDOW', status: 423 })
}

/** The override header's value: X-Tlda-Quiet-Window-Override, or the older sender's X-Tlda-Teaching-Override. */
export function quietWindowOverrideHeader(headers = {}) {
  return headers['x-tlda-quiet-window-override'] ?? headers['x-tlda-teaching-override']
}

/** The override a request carries. A message-ID header from an older sender is ignored. */
export function teachingOverrideFromRequest(req) {
  const flag = quietWindowOverrideHeader(req.headers)
  if (flag !== undefined && flag !== 'true') throw Object.assign(new Error('X-Tlda-Quiet-Window-Override must be true when supplied'), { status: 400 })
  return { override: flag === 'true' }
}

/**
 * A source push. Edits are never refused; every other operation, including a
 * push whose operation is missing or unknown, is a teaching operation.
 */
export async function requireSourceOperation(operation, teaching = {}, target = '') {
  if (operation === 'edit') return
  return requireTeachingOperation(operation || 'unknown', { override: teaching.override === true, target })
}

/**
 * The quiet-window state the server reports in /api/health: `active`, the
 * window the time is inside or null; `evaluatedAt`, the instant it was
 * evaluated; `local`, that instant in the window's zone while one is active;
 * and `warning` when the setting does not load (which means no windows).
 */
export function quietWindowState(now = new Date()) {
  const { setting, warning } = readQuietWindows()
  let active = null
  try { active = activeTeachingWindow(setting, now) } catch (error) {
    return { active: null, evaluatedAt: now.toISOString(), warning: `quiet windows are off: key quietWindows in ${SERVER_YAML} could not be evaluated (${error.message}); nothing is refused until it can` }
  }
  return {
    active, evaluatedAt: now.toISOString(),
    ...(active ? { local: localInstant(now, active.timeZone) } : {}),
    ...(warning ? { warning } : {}),
  }
}

/**
 * A client's check before its first write: read the server's quiet-window
 * state and refuse, before anything is changed, while the server is inside a
 * window, unless overridden. When the state cannot be read -- the request
 * fails, or an older server does not report it -- the client proceeds, and the
 * server still enforces the window on the operation itself.
 */
export async function requireServerQuietWindowClear(operation, { override = false, target = '', command = operation, server = 'the server', readState, log = message => console.warn(message), now = () => new Date() }) {
  if (override === true) return 'override'
  let state
  const readAt = now().toISOString()
  try { state = await readState() } catch (error) {
    log(`quiet-window state could not be read from ${server} at ${readAt} (${error.message}); proceeding, and the server enforces any quiet window on ${operation} itself`)
    return 'unread'
  }
  if (!state || typeof state !== 'object') {
    log(`${server} does not report its quiet-window state (read at ${readAt}); proceeding, and the server enforces any quiet window on ${operation} itself`)
    return 'unreported'
  }
  // A setting that does not load means no windows: reported, never refused.
  // (`error` is what an earlier server of this series reported.)
  if (state.warning || state.error) log(`${server} at ${readAt}: ${state.warning || state.error}`)
  if (state.active) {
    const when = state.local ? `at ${state.local}, evaluated ${state.evaluatedAt}` : `read at ${readAt}`
    throw Object.assign(new Error(`${command}${target ? ` of ${target}` : ''} was refused before anything was changed: ${server} reported, ${when}, that it is inside the quiet window ${describe(state.active)}. To run it anyway, pass --quiet-window-override.`), { code: 'ERR_TEACHING_WINDOW', status: 423 })
  }
  return 'clear'
}

/**
 * A quiet-window refusal from a later step, with what this command had
 * already changed named in front of it. Any other error is returned as it is.
 */
export function namingEarlierChanges(error, changes) {
  const refusal = error?.code === 'ERR_TEACHING_WINDOW'
    || /was refused(?: before anything was changed)?: .*inside the quiet window /.test(error?.message || '')
  if (!refusal || !changes.length) return error
  return Object.assign(new Error(`Already changed before this refusal: ${changes.join('; ')}. ${error.message}`), { code: error.code, status: error.status, cause: error })
}

// Run as a command: `node shared/teaching-guard.mjs <operation> [--quiet-window-override]`.
// Node's stdin marker is not an executable filename to resolve.
if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const [, , operation, ...args] = process.argv
  try {
    // Removed flags are refused by name, as the CLI refuses them: ignored, an
    // older --teaching-override reads as no override at all.
    for (const removed of ['--teaching-override', '--teaching-message-id']) {
      if (args.some(arg => arg === removed || arg.startsWith(`${removed}=`))) throw new Error(`${removed} was removed; quiet windows take --quiet-window-override, with no message ID. Nothing was checked or changed.`)
    }
    await requireTeachingOperation(operation, { override: args.includes('--quiet-window-override') })
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
