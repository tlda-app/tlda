import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { cliEnvironment } from './claude-cloud-executors.mjs'
import { canonicalCloudSession, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// A stored access token this close to expiry is refreshed before use.
const EXPIRY_MARGIN_MS = 60_000

// Read the same isolated native storage as the continuation CLI. Never accept
// an inherited setup token, a caller-supplied token, or a caller-supplied URL.
//
// The stored access token is what the CLI last wrote, and it expires (about 8
// hours after a refresh). Only the CLI refreshes it: a refresh rotates the
// refresh token, so refreshing here could race the CLI and leave the account
// logged out. When the stored token has expired, the account's own CLI is run
// once with a minimal request, which refreshes and stores it, and the
// credential is read again. Measured 2026-11-11: the skip-cloud account's
// stored token had expired 42 hours earlier and every session read was 401.
function createCredentialReader({ run, read, platform, username, now, claudeCommand }) {
  async function stored(accountContext) {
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
    return oauth
  }
  const expired = oauth => Number.isFinite(oauth.expiresAt) && oauth.expiresAt < now() + EXPIRY_MARGIN_MS

  return async function accessToken(accountContext) {
    let oauth = await stored(accountContext)
    if (!expired(oauth)) return oauth.accessToken
    try {
      await run(claudeCommand, ['-p', '--model', 'haiku', 'Reply with OK.'],
        { env: cliEnvironment(accountContext), timeout: 120_000, maxBuffer: 1024 * 1024 })
    } catch { /* Judged by what the account stores next. */ }
    oauth = await stored(accountContext)
    if (expired(oauth)) {
      throw new Error(`Native Claude credential expired at ${new Date(oauth.expiresAt).toISOString()} and the account's CLI did not refresh it; association unchanged`)
    }
    return oauth.accessToken
  }
}

function createSessionFetch({ fetchImpl, accessToken }) {
  return async (accountContext, sessionId) => {
    const token = await accessToken(accountContext)
    try {
      return await fetchImpl(`https://api.anthropic.com/v1/code/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01',
          'anthropic-client-platform': 'claude_code', 'user-agent': 'claude-cli/2.1.292 (external, cli)', 'content-type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(15000),
      })
    } catch { throw new Error('Claude session access request did not complete; association unchanged') }
  }
}

function defaults({ run = promisify(execFile), read = readFile, platform = process.platform, username = userInfo().username,
  fetchImpl = fetch, now = Date.now, claudeCommand = 'claude' } = {}) {
  const accessToken = createCredentialReader({ run, read, platform, username, now, claudeCommand })
  return createSessionFetch({ fetchImpl, accessToken })
}

export function createCloudSessionReader(options = {}) {
  const fetchSession = defaults(options)
  return async (accountContext, sessionId) => {
    const response = await fetchSession(accountContext, sessionId)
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

// What a launched session is doing, for the launch watch (cloud-launch-watch.mjs):
// whether it failed, and the kind of failure. Only the provider's categories
// are returned, never message text.
export function createCloudSessionStateReader(options = {}) {
  const fetchSession = defaults(options)
  return async (accountContext, sessionId) => {
    const response = await fetchSession(accountContext, sessionId)
    if (response.status !== 200) return { status: response.status, state: null }
    let shape = null
    try { shape = (await response.json())?.response_shape || null } catch { /* No state from an unreadable body. */ }
    if (!shape) return { status: response.status, state: null }
    const initError = shape.external_metadata?.last_init_error
    return {
      status: response.status,
      state: {
        session: typeof shape.status === 'string' ? shape.status : null,
        bucket: typeof shape.status_bucket === 'string' ? shape.status_bucket : null,
        initErrorKind: typeof initError?.error_kind === 'string' ? initError.error_kind : null,
      },
    }
  }
}
