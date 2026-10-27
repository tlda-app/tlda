import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Deployment wiring only. A request can assert the explicitly logged override;
// it cannot select a helper, schedule, duration, operation kind or edit exemption.
export async function requireTeachingOperation(operation, { override = false, messageId, target = '' } = {}) {
  const env = process.env
  const helper = env.TLDA_TEACHING_GUARD_HELPER, schedule = env.TLDA_TEACHING_SCHEDULE
  const hash = env.TLDA_TEACHING_HELPER_SHA256
  let receipt
  try {
    if (!helper || !isAbsolute(helper) || !schedule || !isAbsolute(schedule) || !/^[a-f0-9]{64}$/.test(hash || '')) {
      throw new Error('deployment must declare TLDA_TEACHING_GUARD_HELPER, TLDA_TEACHING_SCHEDULE and TLDA_TEACHING_HELPER_SHA256 before explicit operations can run')
    }
    if (createHash('sha256').update(await readFile(helper)).digest('hex') !== hash) throw new Error('teaching evaluator differs from its deployment-owned hash')
    if (typeof override !== 'boolean' || override !== (messageId !== undefined) || (messageId !== undefined && (typeof messageId !== 'string' || !/^[1-9]\d*$/.test(messageId)))) {
      throw new Error('teaching override requires the explicit flag and positive canonical Skip message ID; usable ONLY when Skip is actively talking to the agent AND asked for this operation')
    }
    const options = override ? { GIT_PUSH_OPTION_COUNT: '2', GIT_PUSH_OPTION_0: 'teaching-override', GIT_PUSH_OPTION_1: `teaching-message-id=${messageId}` } : { GIT_PUSH_OPTION_COUNT: '0' }
    const { checkTeachingWindow, TEACHING_GUARD_VERSION } = await import(pathToFileURL(helper).href)
    if (TEACHING_GUARD_VERSION !== 2) throw new Error('teaching evaluator does not implement required operation/duration protocol version 2')
    receipt = checkTeachingWindow(schedule, options, new Date(), operation)
  } catch (error) {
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const [, , operation, ...args] = process.argv
  const index = args.indexOf('--teaching-message-id')
  try {
    await requireTeachingOperation(operation, { override: args.includes('--teaching-override'), ...(index >= 0 ? { messageId: args[index + 1] ?? null } : {}) })
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
