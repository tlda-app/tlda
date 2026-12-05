import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { isInboxNoticeText } from './terminal-notice-gate.mjs'

const runFile = promisify(execFile)
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const threadIdPattern = new RegExp(`^${UUID}$`, 'i')
const acceptedPattern = new RegExp(`^Queued message (${UUID}) for thread (${UUID})\\.$`, 'i')
const queueDbPattern = /^queue_(\d+)\.sqlite$/

// A retry repeats only a pointer to durable mail, never its instruction preview.
export const CODEX_INBOX_DOORBELL = '📬 Check your inbox().'

export function isOrdinaryCodexInboxNotice(content, meta) {
  return meta.fromBroker === true && meta.priority !== 'urgent' && isInboxNoticeText(content)
}

function isCodexInboxDoorbellPayload(payloadJson) {
  try {
    const parsed = JSON.parse(payloadJson)
    const items = parsed?.UserInput?.content
    if (!Array.isArray(items) || items.length !== 1) return false
    const first = items[0]
    return first?.type === 'text' && String(first.text || '').trim() === CODEX_INBOX_DOORBELL
  } catch {
    return false
  }
}

// Check Codex's native queue database read-only so a mid-turn inbox() read
// cannot reset our gate into stacking duplicate `📬 Check your inbox().` turns
// behind one already sitting unpopped in Codex's persistent thread queue.
export function findPendingCodexInboxDoorbell({ env = process.env, threadId = env.CODEX_THREAD_ID } = {}) {
  if (!threadIdPattern.test(threadId || '')) return null
  const home = env.CODEX_HOME || (env.HOME ? path.join(env.HOME, '.codex') : path.join(os.homedir(), '.codex'))
  let entries
  try {
    entries = fs.readdirSync(home)
  } catch {
    return null
  }
  const dbFiles = entries
    .map(name => {
      const m = name.match(queueDbPattern)
      return m ? { name, version: Number(m[1]) } : null
    })
    .filter(Boolean)
    .sort((a, b) => b.version - a.version)
  if (!dbFiles.length) return null

  const dbPath = path.join(home, dbFiles[0].name)
  let db
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 500 })
    const rows = db.prepare('SELECT id, payload_json FROM queued_items WHERE lower(thread_id) = lower(?) ORDER BY queue_order ASC').all(threadId)
    for (const row of rows) {
      if (isCodexInboxDoorbellPayload(row.payload_json)) {
        return { queueId: row.id, threadId }
      }
    }
    return null
  } catch (error) {
    // Missing, locked, or schema-drifted Codex queue DB fails open to `codex queue` so real mail is not dropped.
    process.stderr.write(`[fleet-channel] codex queue dedup probe skipped (${dbPath}): ${error.message}\n`)
    return null
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // Best-effort read-only handle close during probe cleanup.
      }
    }
  }
}

export async function enqueueCodexInboxNotice({ env = process.env, threadId = env.CODEX_THREAD_ID, run = runFile, timeoutMs } = {}) {
  if (!threadIdPattern.test(threadId || '')) {
    throw new Error('Codex inbox queue requires this recipient\'s CODEX_THREAD_ID UUID; nothing was submitted')
  }
  const existing = findPendingCodexInboxDoorbell({ env, threadId })
  if (existing) {
    return { status: 'already-queued', queueId: existing.queueId, threadId: existing.threadId }
  }
  try {
    const { stdout } = await run('codex', ['queue', '--thread', threadId, '--message', CODEX_INBOX_DOORBELL], {
      // Preserve native home resolution and validation, including ~/.codex
      // when the recipient has no CODEX_HOME override.
      env, encoding: 'utf8', timeout: timeoutMs,
    })
    const accepted = String(stdout).trim().match(acceptedPattern)
    if (!accepted || accepted[2].toLowerCase() !== threadId.toLowerCase()) {
      throw new Error('native command did not return an acceptance receipt for this thread')
    }
    return { status: 'accepted', queueId: accepted[1], threadId: accepted[2] }
  } catch (error) {
    // A command killed at its deadline (or failing after its write) may still
    // have queued the doorbell. Codex's queue is the receipt then: retrying
    // would stack a second doorbell behind it.
    const queued = findPendingCodexInboxDoorbell({ env, threadId })
    if (queued) {
      return { status: 'queued-unconfirmed-command', queueId: queued.queueId, threadId: queued.threadId }
    }
    // The existing broker owns retries and its failure budget. A failed command
    // may have committed and already been popped; retry can then duplicate the
    // ordinary doorbell. Neither failure nor native acceptance proves receipt.
    throw new Error(`Codex inbox queue acceptance unconfirmed; broker retry may duplicate the reminder: ${error.message}`, { cause: error })
  }
}
