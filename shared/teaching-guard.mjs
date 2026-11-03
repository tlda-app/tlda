import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CONFIG_DIR, getRuntimeRoot } from './config.mjs'

const MODULE_ROOT = fileURLToPath(new URL('..', import.meta.url))

// Preserve the declared current-link path: resolving it into a release would
// select a release-local authority rather than the deployment's own files.
export async function deploymentTeachingInputs({ moduleRoot = MODULE_ROOT, runtime = getRuntimeRoot(null, MODULE_ROOT), configDir = CONFIG_DIR } = {}) {
  if (basename(moduleRoot) === 'checkout') {
    const role = dirname(moduleRoot), config = join(role, 'config/deploy.json')
    const helper = join(role, 'bin/teaching-window.mjs'), schedule = join(role, 'config/teaching-windows.json')
    let pins
    try { pins = JSON.parse(await readFile(config, 'utf8')).teachingGuard }
    catch (error) { throw new Error(`${config}: cannot read valid deployment JSON (${error.message})`) }
    if (!pins || Object.keys(pins).sort().join(',') !== 'helperSha256,scheduleSha256'
      || !/^[a-f0-9]{64}$/.test(pins.helperSha256 || '') || !/^[a-f0-9]{64}$/.test(pins.scheduleSha256 || '')) {
      throw new Error(`${config}: teachingGuard requires helperSha256 and scheduleSha256 for ${helper} and ${schedule}`)
    }
    for (const [path, expected] of [[helper, pins.helperSha256], [schedule, pins.scheduleSha256]]) {
      const actual = createHash('sha256').update(await readFile(path)).digest('hex')
      if (actual !== expected) throw new Error(`${path}: installed SHA-256 ${actual} differs from ${config} pin ${expected}`)
    }
    return { helper, schedule }
  }
  if (!runtime.declared || !isAbsolute(runtime.runtimeRoot || '') || !basename(runtime.runtimeRoot).endsWith('-current')) {
    throw new Error(`${join(configDir, 'daemon.yaml')}: explicit operations require the existing declared managed runtimeRoot ending in -current, or installed role checkout with ${join(dirname(moduleRoot), 'config/deploy.json')}; observed runtimeRoot=${JSON.stringify(runtime.runtimeRoot)}, declared=${runtime.declared}`)
  }
  const deployRoot = dirname(runtime.runtimeRoot)
  return { helper: join(deployRoot, '_utils/teaching-window.mjs'), schedule: join(deployRoot, 'config/teaching-windows.json') }
}

// Requests can assert only the logged override, never select authority paths.
export async function requireTeachingOperation(operation, { override = false, messageId, target = '' } = {}) {
  let receipt, inputs
  try {
    inputs = await deploymentTeachingInputs()
    const { helper, schedule } = inputs
    if (typeof override !== 'boolean' || override !== (messageId !== undefined) || (messageId !== undefined && (typeof messageId !== 'string' || !/^[1-9]\d*$/.test(messageId)))) {
      throw new Error('teaching override requires the explicit flag and positive canonical Skip message ID; usable ONLY when Skip is actively talking to the agent AND asked for this operation')
    }
    const options = override ? { GIT_PUSH_OPTION_COUNT: '2', GIT_PUSH_OPTION_0: 'teaching-override', GIT_PUSH_OPTION_1: `teaching-message-id=${messageId}` } : { GIT_PUSH_OPTION_COUNT: '0' }
    const { checkTeachingWindow, TEACHING_GUARD_VERSION } = await import(pathToFileURL(helper).href)
    if (TEACHING_GUARD_VERSION !== 2) throw new Error('teaching evaluator does not implement required operation/duration protocol version 2')
    receipt = checkTeachingWindow(schedule, options, new Date(), operation)
  } catch (error) {
    if (inputs) error.message = `${inputs.schedule}: ${error.message}`
    console.warn(`${new Date().toISOString()} teaching guard operation=${operation} target=${JSON.stringify(target)} REFUSED: ${error.message}`)
    throw Object.assign(error, { code: 'ERR_TEACHING_WINDOW', status: 423 })
  }
  console.warn(`${new Date().toISOString()} teaching guard operation=${operation} target=${JSON.stringify(target)} ${receipt}`)
  return receipt
}

export function teachingOverrideFromRequest(req) {
  const flag = req.headers?.['x-tlda-teaching-override']
  if (flag !== undefined && flag !== 'true') throw Object.assign(new Error('X-Tlda-Teaching-Override must be true when supplied'), { status: 400 })
  return { override: flag === 'true', ...(req.headers?.['x-tlda-teaching-message-id'] !== undefined ? { messageId: req.headers['x-tlda-teaching-message-id'] } : {}) }
}

export async function requireSourceOperation(operation, teaching = {}, target = '') {
  if (!['edit', 'rebuild', 'relink', 'base-propagation'].includes(operation)) {
    throw Object.assign(new Error('source push has missing or unknown operation metadata; upgrade the sender and retry the original operation without relabeling it as an edit; retained source must not be overwritten or discarded'), { status: 423 })
  }
  if (operation !== 'edit') return requireTeachingOperation(operation, { ...teaching, target })
}

// Node's stdin marker is not an executable filename to resolve.
if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const [, , operation, ...args] = process.argv
  const index = args.indexOf('--teaching-message-id')
  try {
    await requireTeachingOperation(operation, { override: args.includes('--teaching-override'), ...(index >= 0 ? { messageId: args[index + 1] ?? null } : {}) })
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
