// Remaining allowance per seat a launch on this machine can use, read from each
// provider with the login the launch itself would use (launch-credentials.mjs).
//
// Ported from todd's provider-usage collectors, with two differences: the
// logins are found by the launch's rules rather than by paths chosen for one
// install, and nothing here spends quota (todd's 1-token /v1/messages fallback
// for setup-token Claude logins is left out, so such a login reports unknown).
//
// Read-only: a token is read where it already is and never refreshed. Every
// failure is `unknown` with a fixed reason; a provider's own response text and
// a credential never leave this module. The endpoints are undocumented and may
// change, which is one more reason a failure must read as unknown, not as a
// number.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { agyAppDataDirFor, claudeAccountTokens, codexHomeFor } from './launch-credentials.mjs'

const DEFAULT_TIMEOUT_MS = 5_000
// `muse usage --json` is a local process, not an HTTP call: measured on the
// Mini at load 28 it took 3.9-5.8 s, so the 5 s HTTP bound killed it about
// half the time. Nothing waits on a refresh any more, so it gets room.
const MUSE_USAGE_TIMEOUT_MS = 20_000
const MUSE_NO_USAGE_REASON = "Muse's server sent no usage data this time"
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage?at_wall=1&skip_spend=1'
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const AGY_USAGE_URL = 'https://aicode.googleapis.com/v1alpha:fetchQuotaStatus'
const AGY_KEYRING_REASON = 'logged in via Keychain; usage unknown'
// The Keychain service agy's keyring login lives under (measured on the
// Mini: the `gemini` generic-password item's modification tracks agy's
// keyringAuth log lines). Presence is asked without `-w`, so no secret is
// ever read here.
const AGY_KEYCHAIN_SERVICE = 'gemini'

/** A seat is exhausted when any of its windows is used up, or its provider says so. */
function seat(base, { windows = [], limitReached = false, plan = null, now }) {
  const exhausted = limitReached || windows.some(w => w.usedPercent >= 100)
  return { ...base, status: exhausted ? 'exhausted' : 'ok', windows, ...(plan ? { plan } : {}), observedAt: now }
}
const unknown = (base, reason, now) => ({ ...base, status: 'unknown', reason, observedAt: now })

async function fetchJson(ctx, url, headers) {
  let res
  try {
    res = await ctx.fetchFn(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(ctx.timeoutMs) })
  } catch (e) {
    return { ok: false, status: 0, timedOut: e?.name === 'TimeoutError' }
  }
  let json = null
  try { json = JSON.parse(await res.text()) } catch { json = null }
  return { ok: !!res.ok, status: res.status || 0, json }
}

function httpReason(res) {
  if (res.status === 0) return `provider unreachable (${res.timedOut ? 'timed out' : 'network error'})`
  if (res.status === 401) return 'login expired'
  if (res.status === 403) return 'this login cannot read usage (HTTP 403)'
  if (res.status === 429) return 'provider rate-limited this check (HTTP 429)'
  return `provider returned HTTP ${res.status}`
}

const nonEmpty = value => (typeof value === 'string' && value ? value : null)

function jwtExpired(token, nowMs) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'))
    return Number.isFinite(payload.exp) ? nowMs >= payload.exp * 1000 : false
  } catch { return false }
}

function claudeWindows(j) {
  const windows = []
  for (const [name, w] of [['5h', j.five_hour], ['weekly', j.seven_day], ['weekly opus', j.seven_day_opus], ['weekly sonnet', j.seven_day_sonnet]]) {
    if (!w || !Number.isFinite(w.utilization)) continue
    const resets = w.resets_at ? Date.parse(w.resets_at) : NaN
    windows.push({ name, usedPercent: w.utilization, resetsAtMs: Number.isFinite(resets) ? resets : null })
  }
  return windows
}

const EXPIRED = Symbol('expired login')

async function claudeSeat(ctx, base, token) {
  if (token === EXPIRED) return unknown(base, 'login expired (Claude Code refreshes it when it next runs)', ctx.now)
  if (!token) return unknown(base, 'no Claude login found where a launch reads it', ctx.now)
  const res = await fetchJson(ctx, CLAUDE_USAGE_URL, {
    Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json',
  })
  if (!res.ok) return unknown(base, httpReason(res), ctx.now)
  const windows = claudeWindows(res.json || {})
  return windows.length ? seat(base, { windows, now: ctx.now }) : unknown(base, 'unrecognized usage response', ctx.now)
}

// The login a Claude launch uses when it selects no account: Claude Code's own,
// in the keychain on macOS.
async function claudeDefaultToken(ctx) {
  const r = await ctx.run('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])
  if (!r?.ok) return null
  try {
    const oauth = JSON.parse(String(r.stdout).trim())?.claudeAiOauth || {}
    if (!nonEmpty(oauth.accessToken)) return null
    return Number.isFinite(oauth.expiresAt) && ctx.now > oauth.expiresAt ? EXPIRED : oauth.accessToken
  } catch { return null }
}

function codexWindow(w) {
  if (!w || !Number.isFinite(w.used_percent)) return null
  const secs = Number.isFinite(w.limit_window_seconds) ? w.limit_window_seconds : null
  const name = secs === 18_000 ? '5h' : secs === 604_800 ? 'weekly' : (secs ? `${secs}s` : 'window')
  return { name, usedPercent: w.used_percent, resetsAtMs: Number.isFinite(w.reset_at) ? w.reset_at * 1000 : null }
}

async function codexSeat(ctx) {
  const authFile = path.join(codexHomeFor(ctx.config, ctx.env, ctx.home), 'auth.json')
  const base = { harness: 'codex', label: 'Codex', source: 'chatgpt.com wham/usage' }
  let tokens
  try { tokens = JSON.parse(ctx.readFile(authFile))?.tokens || {} } catch {
    return unknown(base, 'no Codex login found where a launch reads it', ctx.now)
  }
  const accessToken = nonEmpty(tokens.access_token)
  if (!accessToken) return unknown(base, 'no Codex login found where a launch reads it', ctx.now)
  if (jwtExpired(accessToken, ctx.now)) return unknown(base, 'login expired', ctx.now)
  const res = await fetchJson(ctx, CODEX_USAGE_URL, {
    Authorization: `Bearer ${accessToken}`, Accept: 'application/json',
    ...(nonEmpty(tokens.account_id) ? { 'ChatGPT-Account-Id': tokens.account_id } : {}),
  })
  if (!res.ok) return unknown(base, httpReason(res), ctx.now)
  const j = res.json || {}
  const windows = [codexWindow(j.rate_limit?.primary_window), codexWindow(j.rate_limit?.secondary_window)].filter(Boolean)
  if (!windows.length) return unknown(base, 'unrecognized usage response', ctx.now)
  return seat(base, { windows, limitReached: j.rate_limit?.limit_reached === true, plan: nonEmpty(j.plan_type), now: ctx.now })
}

function agyWindow(name, b) {
  if (!b || !Number.isFinite(b.remainingFraction)) return null
  const resets = typeof b.resetTime === 'string' ? Date.parse(b.resetTime) : NaN
  return { name, usedPercent: Math.round((1 - Math.max(0, Math.min(1, b.remainingFraction))) * 100), resetsAtMs: Number.isFinite(resets) ? resets : null }
}

function agyWindows(j) {
  const groups = Array.isArray(j?.quotaSummary?.groups) ? j.quotaSummary.groups : []
  const group = groups.find(g => /gemini/i.test(String(g?.displayName || '')))
    || groups.find(g => Array.isArray(g?.buckets) && g.buckets.some(b => /^gemini-/i.test(String(b?.bucketId || ''))))
    || groups[0]
  const buckets = Array.isArray(group?.buckets) ? group.buckets : []
  const windows = [
    agyWindow('5h', buckets.find(b => b?.bucketId === 'gemini-5h' || b?.refreshWindowLabel === '5h' || b?.window === '5h')),
    agyWindow('weekly', buckets.find(b => b?.bucketId === 'gemini-weekly' || b?.refreshWindowLabel === 'weekly' || b?.window === 'weekly')),
  ].filter(Boolean)
  if (windows.length) return windows
  const model = (Array.isArray(j?.buckets) ? j.buckets : []).find(b => /^gemini-/i.test(String(b?.model?.modelId || b?.modelId || '')) && Number.isFinite(b?.remainingFraction))
  const fallback = agyWindow('window', model)
  return fallback ? [fallback] : []
}

// agy 1.5.20+ keeps its login in the macOS Keychain (its log: "ChainedAuth:
// authenticated via keyring"), so the old antigravity-oauth-token file can be
// absent from the launch's app-data dir while a launch signs in fine. Presence
// is asked of the Keychain by service name and exit code only — no `-w`, so
// no secret is read and the metadata output is discarded. (Availability
// proves agy auth by running `agy models`; that takes 13s+ under load on the
// Mini, fine for an availability probe but needless here, where the only
// question is whether a login exists at all.) Off macOS there is no such
// item to ask about, so the old reason stands.
async function agyKeyringLoginPresent(ctx) {
  if (process.platform !== 'darwin' || typeof ctx.run !== 'function') return false
  try {
    const r = await ctx.run('security', ['find-generic-password', '-s', AGY_KEYCHAIN_SERVICE])
    return r?.ok === true
  } catch { return false }
}

async function agySeat(ctx) {
  const base = { harness: 'agy', label: 'agy (Gemini)', source: 'aicode.googleapis.com fetchQuotaStatus' }
  const noFileLogin = async () => unknown(base,
    await agyKeyringLoginPresent(ctx) ? AGY_KEYRING_REASON : 'no agy login found where a launch reads it', ctx.now)
  const tokenFile = path.join(agyAppDataDirFor(ctx.env, ctx.home), 'antigravity-oauth-token')
  let token
  try { token = JSON.parse(ctx.readFile(tokenFile))?.token || {} } catch {
    return noFileLogin()
  }
  const accessToken = nonEmpty(token.access_token)
  if (!accessToken) return noFileLogin()
  const expiry = typeof token.expiry === 'string' ? Date.parse(token.expiry) : NaN
  if (Number.isFinite(expiry) && ctx.now >= expiry) return unknown(base, 'login expired', ctx.now)
  const res = await fetchJson(ctx, AGY_USAGE_URL, { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' })
  if (!res.ok) return unknown(base, httpReason(res), ctx.now)
  const windows = agyWindows(res.json || {})
  return windows.length ? seat(base, { windows, now: ctx.now }) : unknown(base, 'unrecognized usage response', ctx.now)
}

async function museSeat(ctx) {
  const base = { harness: 'muse', label: 'Muse', source: 'muse usage --json' }
  const timeoutMs = ctx.museTimeoutMs || MUSE_USAGE_TIMEOUT_MS
  const r = await ctx.run(ctx.musePath || 'muse', ['usage', '--json'], { timeoutMs, env: { ...ctx.env, ...(ctx.museConfigHome ? { XDG_CONFIG_HOME: ctx.museConfigHome } : {}) } })
  // Measured on the Mini: with an API-key login (META_API_KEY) Muse launches,
  // but `muse usage --json` exits 1 with "not logged in: run `muse login`
  // first" on stderr and nothing on stdout, which JSON.parse read as
  // unparsable. Usage needs a `muse login` session.
  const said = `${r?.stderr || ''}\n${r?.stdout || ''}`
  if (/not logged in/i.test(said)) return unknown(base, 'muse usage needs a `muse login` session (an API-key login cannot read usage)', ctx.now)
  // Killed with nothing said (no exit status, no output): it ran out of time.
  if (!r?.ok && r?.status == null && !String(r?.stderr || '').trim()) return unknown(base, `muse usage --json did not finish within ${timeoutMs}ms`, ctx.now)
  if (!r?.ok) return unknown(base, 'muse usage --json failed', ctx.now)
  // The JSON object is the last line that parses; anything Muse prints
  // before it (a notice, an update hint) is not the reading.
  let parsed = null
  for (const line of String(r.stdout || '').trim().split('\n').reverse()) {
    try { parsed = JSON.parse(line.trim()); break } catch { /* not the JSON line */ }
  }
  if (!parsed) { try { parsed = JSON.parse(String(r.stdout).trim()) } catch { parsed = null } }
  // Not reproduced by hand (sequential or concurrent runs on the Mini all gave
  // JSON), so the reason carries what Muse printed: the next one says what it was.
  if (!parsed) {
    const excerpt = String(r.stdout || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    return unknown(base, `muse usage --json returned unparsable output (exit 0, ${String(r.stdout || '').length} characters: ${JSON.stringify(excerpt)})`, ctx.now)
  }
  const allowance = parsed?.allowance
  // Muse's server answers this intermittently ("the server sent no usage data
  // for this subscription"): measured on the Mini, it alternated with real
  // readings showing the weekly window 72% used. Not a reading of zero; the
  // seat cache answers it from the last good reading.
  if (!allowance && parsed?.reason === 'server_sent_no_usage') return unknown(base, MUSE_NO_USAGE_REASON, ctx.now)
  if (!allowance) return unknown(base, 'muse reported no allowance', ctx.now)
  const window = (name, w) => (w && Number.isFinite(w.usedPercent) ? { name, usedPercent: w.usedPercent, resetsAtMs: Number.isFinite(w.resetsAtMs) ? w.resetsAtMs : null } : null)
  return seat(base, { windows: [window('window', allowance.window), window('weekly', allowance.weekly)].filter(Boolean), plan: nonEmpty(allowance.tier), now: ctx.now })
}

/**
 * Usage for each seat a launch from `config` can use, for the harnesses whose
 * binary is installed (`installed`, by harness kind). One entry per declared
 * Claude account plus the Claude login a launch uses when it selects none.
 */
export async function collectSeatUsage({ config = {}, installed = {}, env = process.env, home = os.homedir(), museConfigHome = null, musePath = null, deps = {} } = {}) {
  const ctx = {
    config, env, home, museConfigHome, musePath,
    run: deps.run,
    fetchFn: deps.fetchFn || globalThis.fetch,
    readFile: deps.readFile || (file => fs.readFileSync(file, 'utf8')),
    now: deps.now ? deps.now() : Date.now(),
    timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT_MS,
  }
  const jobs = []
  if (installed.claude) {
    jobs.push(claudeDefaultToken(ctx).then(token => claudeSeat(ctx, { harness: 'claude', account: null, label: 'Claude (login in place)', source: 'api.anthropic.com oauth/usage' }, token)))
    for (const { name, token } of claudeAccountTokens(config, home).accounts) {
      let held = null
      try { held = nonEmpty(String(ctx.readFile(token)).trim()) } catch { held = null }
      jobs.push(claudeSeat(ctx, { harness: 'claude', account: name, label: `Claude ${name}`, source: 'api.anthropic.com oauth/usage' }, held))
    }
  }
  if (installed.codex) jobs.push(codexSeat(ctx))
  if (installed.agy) jobs.push(agySeat(ctx))
  if (installed.muse && typeof ctx.run === 'function') jobs.push(museSeat(ctx))
  const settled = await Promise.allSettled(jobs)
  return settled.map(result => (result.status === 'fulfilled' ? result.value : { status: 'unknown', reason: 'usage check failed', observedAt: ctx.now }))
}

const seatKey = s => `${s.harness}:${s.account || ''}`

/**
 * One collection shared by concurrent callers, a recent result reused for
 * `ttlMs`, and a seat whose live check was rate-limited answered from its last
 * good reading within `staleOnRateLimitMs`, marked with when that was.
 * In memory only: a daemon restart starts empty.
 */
//
// NEVER A WAIT ON THE PROBE unless the caller asks for one. A reading is
// answered at once from memory; a stale or missing one starts a refresh in the
// background. `waitMs` bounds how long a caller with no reading at all will
// wait for that refresh (the Mint UI and the CLI, briefly); 0 never waits (a
// mint). `peek()` reads what is held without starting anything.
export function createSeatUsageCache({ ttlMs = 60_000, staleOnRateLimitMs = 30 * 60_000, now = Date.now } = {}) {
  let cached = null
  let inFlight = null
  const lastGood = new Map()
  function refresh(collect) {
    inFlight = (async () => {
      try {
        const seats = (await collect()).map(s => {
          if (s.status === 'ok' || s.status === 'exhausted') { lastGood.set(seatKey(s), s); return s }
          // A provider that declined this one check (rate-limited, or Muse's
          // server sending no data) is answered from the last good reading.
          const prev = (/HTTP 429/.test(s.reason || '') || s.reason === MUSE_NO_USAGE_REASON) && lastGood.get(seatKey(s))
          return prev && now() - prev.observedAt <= staleOnRateLimitMs ? { ...prev, stale: true } : s
        })
        cached = { at: now(), value: seats }
        return seats
      } catch {
        // A failed refresh keeps the last reading; the next read tries again.
        return cached?.value ?? null
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }
  async function usage(collect, { waitMs = Infinity } = {}) {
    if (cached && now() - cached.at < ttlMs) return cached.value
    const pending = inFlight || refresh(collect)
    if (cached) return cached.value
    if (waitMs <= 0) return null
    if (waitMs === Infinity) return pending
    let timer
    const giveUp = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); timer.unref?.() })
    try { return await Promise.race([pending, giveUp]) } finally { clearTimeout(timer) }
  }
  usage.peek = () => (cached ? { seats: cached.value, observedAt: cached.at, fresh: now() - cached.at < ttlMs } : null)
  usage.refreshing = () => inFlight !== null
  return usage
}
