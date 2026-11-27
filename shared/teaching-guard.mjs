import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CONFIG_DIR, loadServerConfig } from './config.mjs'
import { activeTeachingWindow } from './teaching-window.mjs'

const SERVER_YAML = join(CONFIG_DIR, 'server.yaml')

/**
 * The `quietWindows` setting of this machine's server.yaml. A machine with
 * no server.yaml has no windows. A server.yaml that does not load throws:
 * an unreadable setting is not read as "no windows".
 */
export function configuredTeachingWindows() {
  if (!existsSync(SERVER_YAML)) return null
  return loadServerConfig().quietWindows || null
}

function describe(window) {
  return `${window.days.join(', ')} ${window.start}-${window.end} (${window.timeZone})`
}

/**
 * Refuses `operation` while the time is inside a configured quiet window,
 * unless `override` is true. `messageId` is accepted from older senders and
 * ignored. `windows` and `now` are for tests; by default the setting is read
 * from server.yaml at the time of the call.
 */
export async function requireTeachingOperation(operation, { override = false, target = '', windows, now = new Date() } = {}) {
  const log = verdict => console.warn(`${now.toISOString()} quiet-window guard operation=${operation} target=${JSON.stringify(target)} ${verdict}`)
  let window
  try {
    if (typeof override !== 'boolean') throw new Error('the quiet-window override must be true or false')
    window = activeTeachingWindow(windows === undefined ? configuredTeachingWindows() : windows, now)
  } catch (error) {
    log(`REFUSED: ${error.message}`)
    throw Object.assign(error, { code: 'ERR_TEACHING_WINDOW', status: 423 })
  }
  if (!window) {
    const receipt = 'allowed: not inside a quiet window'
    log(receipt)
    return receipt
  }
  if (override) {
    const receipt = `allowed by the quiet-window override, inside the quiet window ${describe(window)}`
    log(receipt)
    return receipt
  }
  const error = new Error(`${operation}${target ? ` of ${target}` : ''} was refused: it is inside the quiet window ${describe(window)} set in quietWindows of ${SERVER_YAML}. Nothing was changed. To run it anyway, pass the quiet-window override (tlda: --quiet-window-override; HTTP: X-Tlda-Quiet-Window-Override: true).`)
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
 * The quiet-window state the server reports in /api/health: `{ active }`,
 * the window the time is inside or null, or `{ error }` when the setting does
 * not load.
 */
export function quietWindowState(now = new Date()) {
  try { return { active: activeTeachingWindow(configuredTeachingWindows(), now) } }
  catch (error) { return { error: error.message } }
}

/**
 * A client's check before its first write: read the server's quiet-window
 * state and refuse, before anything is changed, while the server is inside a
 * window, unless overridden. When the state cannot be read -- the request
 * fails, or an older server does not report it -- the client proceeds, and the
 * server still enforces the window on the operation itself.
 */
export async function requireServerQuietWindowClear(operation, { override = false, target = '', readState, log = message => console.warn(message) }) {
  if (override === true) return 'override'
  let state
  try { state = await readState() } catch (error) {
    log(`quiet-window state could not be read from the server (${error.message}); proceeding, and the server enforces any quiet window on ${operation} itself`)
    return 'unread'
  }
  if (!state || typeof state !== 'object') {
    log(`the server does not report its quiet-window state; proceeding, and the server enforces any quiet window on ${operation} itself`)
    return 'unreported'
  }
  if (state.error) {
    throw Object.assign(new Error(`${operation}${target ? ` of ${target}` : ''} was refused before anything was changed: the server's quietWindows setting does not load (${state.error}).`), { code: 'ERR_TEACHING_WINDOW', status: 423 })
  }
  if (state.active) {
    throw Object.assign(new Error(`${operation}${target ? ` of ${target}` : ''} was refused before anything was changed: the server is inside the quiet window ${describe(state.active)}. To run it anyway, pass --quiet-window-override.`), { code: 'ERR_TEACHING_WINDOW', status: 423 })
  }
  return 'clear'
}

/**
 * A quiet-window refusal from a later step, with what this command had
 * already changed named in front of it. Any other error is returned as it is.
 */
export function namingEarlierChanges(error, changes) {
  const refusal = error?.code === 'ERR_TEACHING_WINDOW' || error?.status === 423 || /quiet window/.test(error?.message || '')
  if (!refusal || !changes.length) return error
  return Object.assign(new Error(`Already changed before this refusal: ${changes.join('; ')}. ${error.message}`), { code: error.code, status: error.status, cause: error })
}

// Run as a command: `node shared/teaching-guard.mjs <operation> [--quiet-window-override]`.
// An older caller's `--teaching-override` is the same flag, and its
// `--teaching-message-id <id>` is accepted and ignored.
// Node's stdin marker is not an executable filename to resolve.
if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const [, , operation, ...args] = process.argv
  try {
    await requireTeachingOperation(operation, { override: args.includes('--quiet-window-override') || args.includes('--teaching-override') })
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
