import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { cliEnvironment } from './claude-cloud-executors.mjs'
import { canonicalCloudSession, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// Read the same isolated native storage as the continuation CLI. Never accept
// an inherited setup token, a caller-supplied token, or a caller-supplied URL.
export function createCloudSessionReader({ run = promisify(execFile), read = readFile,
  platform = process.platform, username = userInfo().username, fetchImpl = fetch } = {}) {
  return async (accountContext, sessionId) => {
    let raw
    if (platform === 'darwin') {
      const suffix = createHash('sha256').update(accountContext.normalize('NFC')).digest('hex').slice(0, 8)
      try {
        const result = await run('security', ['find-generic-password', '-a', username, '-s', `Claude Code-credentials-${suffix}`, '-w'],
          { env: cliEnvironment(accountContext), timeout: 3000, maxBuffer: 1024 * 1024 })
        raw = result.stdout || undefined
      } catch { /* Native storage also falls back to the account's file. */ }
    }
    let credential
    try { credential = JSON.parse(raw ?? await read(join(accountContext, '.credentials.json'), 'utf8')) }
    catch { throw new Error('Native Claude credential could not be read for the configured account; association unchanged') }
    const oauth = credential?.claudeAiOauth
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken || !oauth.scopes?.includes('user:sessions:claude_code')) {
      throw new Error('Native Claude credential lacks the cloud session scope; association unchanged')
    }
    let response
    try {
      response = await fetchImpl(`https://api.anthropic.com/v1/code/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { authorization: `Bearer ${oauth.accessToken}`, 'anthropic-version': '2023-06-01',
          'anthropic-client-platform': 'claude_code', 'user-agent': 'claude-cli/2.1.292 (external, cli)', 'content-type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(15000),
      })
    } catch { throw new Error('Claude session access request did not complete; association unchanged') }
    let returnedSession = null
    if (response.status === 200) {
      let body
      try { body = await response.json() } catch { /* An unverified body cannot authorize a move. */ }
      const id = body?.response_shape?.id
      if (isCloudSessionId(id)) returnedSession = canonicalCloudSession(id)
    }
    return { status: response.status, sessionId: returnedSession }
  }
}
