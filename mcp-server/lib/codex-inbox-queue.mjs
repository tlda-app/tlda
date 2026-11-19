import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isInboxNoticeText } from './terminal-notice-gate.mjs'

const runFile = promisify(execFile)
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const threadIdPattern = new RegExp(`^${UUID}$`, 'i')
const acceptedPattern = new RegExp(`^Queued message (${UUID}) for thread (${UUID})\\.$`, 'i')

// A retry repeats only a pointer to durable mail, never its instruction preview.
export const CODEX_INBOX_DOORBELL = '📬 Check your inbox().'

export function isOrdinaryCodexInboxNotice(content, meta) {
  return meta.fromBroker === true && meta.priority !== 'urgent' && isInboxNoticeText(content)
}

export async function enqueueCodexInboxNotice({ env = process.env, run = runFile, timeoutMs } = {}) {
  const threadId = env.CODEX_THREAD_ID
  if (!threadIdPattern.test(threadId || '')) {
    throw new Error('Codex inbox queue requires this recipient\'s CODEX_THREAD_ID UUID; nothing was submitted')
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
    // The existing broker owns retries and its failure budget. A failed command
    // may have committed before losing its response; retry can duplicate the
    // ordinary doorbell. Neither failure nor native acceptance proves receipt.
    throw new Error(`Codex inbox queue acceptance unconfirmed; broker retry may duplicate the reminder: ${error.message}`, { cause: error })
  }
}
