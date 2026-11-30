import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { collectSeatUsage, createSeatUsageCache } from './provider-usage.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) })

function machine(t) {
  const root = mkdtempSync(join(tmpdir(), 'seat-usage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agentConfigDir = join(root, 'configs', 'app')
  mkdirSync(join(agentConfigDir, 'codex'), { recursive: true })
  writeFileSync(join(agentConfigDir, 'codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-token', account_id: 'acct' } }))
  mkdirSync(join(root, 'tokens'), { recursive: true })
  writeFileSync(join(root, 'tokens', 'team'), 'setup-token-team\n')
  const config = { agentConfigDir, accounts: { claude: { default: 'max', values: {
    max: { configRoot: join(root, 'configs'), token: join(root, 'tokens', 'max') },
    team: { configRoot: join(root, 'configs-team'), token: join(root, 'tokens', 'team') },
  } } } }
  return { root, config }
}

test('each seat a launch can use reports what is left and when it resets, read with the launch\'s own login', async t => {
  const { root, config } = machine(t)
  const asked = []
  const fetchFn = async (url, { headers }) => {
    asked.push([url.split('?')[0], headers.Authorization])
    if (url.includes('wham/usage')) {
      return response(200, { plan_type: 'pro', rate_limit: {
        limit_reached: true,
        primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 3600 },
        secondary_window: { used_percent: 62, limit_window_seconds: 604_800, reset_at: NOW / 1000 + 86_400 },
      } })
    }
    if (headers.Authorization === 'Bearer default-login') {
      return response(200, { five_hour: { utilization: 40, resets_at: '2026-11-29T14:00:00Z' }, seven_day: { utilization: 10, resets_at: '2026-12-02T00:00:00Z' } })
    }
    // A setup-token login cannot read usage.
    return response(403, { error: 'scope' })
  }
  const run = async (command, args) => (command === 'security' && (args || []).includes('Claude Code-credentials')
    ? { ok: true, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'default-login', expiresAt: NOW + 3_600_000 } }) }
    : { ok: false })
  const seats = await collectSeatUsage({ config, home: root, env: {}, installed: { claude: true, codex: true, agy: true }, deps: { fetchFn, run, now: () => NOW } })
  const by = Object.fromEntries(seats.map(s => [`${s.harness}${s.account ? `:${s.account}` : ''}`, s]))

  assert.equal(by.codex.status, 'exhausted')
  assert.deepEqual(by.codex.windows, [
    { name: '5h', usedPercent: 100, resetsAtMs: NOW + 3_600_000 },
    { name: 'weekly', usedPercent: 62, resetsAtMs: NOW + 86_400_000 },
  ])
  assert.equal(by.claude.status, 'ok')
  assert.deepEqual(by.claude.windows[0], { name: '5h', usedPercent: 40, resetsAtMs: Date.parse('2026-11-29T14:00:00Z') })
  assert.deepEqual([by['claude:team'].status, by['claude:team'].reason], ['unknown', 'this login cannot read usage (HTTP 403)'])
  assert.deepEqual([by['claude:max'].status, by['claude:max'].reason], ['unknown', 'no Claude login found where a launch reads it'])
  assert.deepEqual([by.agy.status, by.agy.reason], ['unknown', 'no agy login found where a launch reads it'])
  // The Codex login read is the lane's, and nothing spends quota: only GETs of usage endpoints.
  assert.ok(asked.some(([url, auth]) => url.endsWith('wham/usage') && auth === 'Bearer codex-token'))
  assert.ok(asked.every(([url]) => /oauth\/usage|wham\/usage/.test(url)), JSON.stringify(asked))
  assert.equal(JSON.stringify(seats).includes('codex-token'), false, 'no credential leaves the module')
})

test('agy: no token file but a Keychain login says so, without reading any secret', async t => {
  const { root, config } = machine(t)
  const commands = []
  const run = async (command, args) => {
    commands.push([command, ...(args || [])])
    return command === 'security' && (args || []).includes('gemini')
      ? { ok: true, stdout: 'keychain: "/Users/test/Library/Keychains/login.keychain-db"\nclass: "genp"\n', stderr: '' }
      : { ok: false }
  }
  let fetched = false
  const [seat] = await collectSeatUsage({
    config, home: root, env: {}, installed: { agy: true },
    deps: { run, fetchFn: async () => { fetched = true; throw new Error('must not fetch without a token') }, now: () => NOW },
  })
  assert.equal(seat.harness, 'agy')
  assert.equal(seat.status, 'unknown')
  if (process.platform === 'darwin') {
    assert.equal(seat.reason, 'logged in via Keychain; usage unknown')
    assert.deepEqual(commands, [['security', 'find-generic-password', '-s', 'gemini']])
    assert.ok(!commands.flat().includes('-w'), 'presence only: the secret is never asked for')
  } else {
    assert.equal(seat.reason, 'no agy login found where a launch reads it')
  }
  assert.equal(fetched, false)
  // No Keychain item: the old reason stands rather than inventing a login.
  const [out] = await collectSeatUsage({
    config, home: root, env: {}, installed: { agy: true },
    deps: { run: async () => ({ ok: false, stdout: '', stderr: 'The specified item could not be found in the keychain.' }), now: () => NOW },
  })
  assert.deepEqual([out.status, out.reason], ['unknown', 'no agy login found where a launch reads it'])
})

test('a provider failure reads as unknown, never as a number', async t => {
  const { root, config } = machine(t)
  const seats = await collectSeatUsage({ config, home: root, env: {}, installed: { codex: true }, deps: { fetchFn: async () => { throw new Error('offline') }, now: () => NOW } })
  assert.deepEqual(seats.map(s => [s.harness, s.status, s.reason]), [['codex', 'unknown', 'provider unreachable (network error)']])
})

test('the cache reuses a recent reading, and answers a rate-limited check from the last good one', async () => {
  let clock = NOW
  const cache = createSeatUsageCache({ ttlMs: 60_000, staleOnRateLimitMs: 30 * 60_000, now: () => clock })
  let calls = 0
  const good = [{ harness: 'codex', account: null, status: 'ok', windows: [{ name: '5h', usedPercent: 30, resetsAtMs: null }], observedAt: NOW }]
  const limited = [{ harness: 'codex', account: null, status: 'unknown', reason: 'provider rate-limited this check (HTTP 429)', observedAt: NOW + 120_000 }]
  assert.deepEqual(await cache(async () => { calls++; return good }), good)
  assert.deepEqual(await cache(async () => { calls++; return limited }), good, 'within the TTL nothing is asked again')
  assert.equal(calls, 1)
  clock += 120_000
  // Stale: the held reading is answered at once, and a refresh starts behind it.
  assert.deepEqual(await cache(async () => { calls++; return limited }), good)
  await new Promise(resolve => setImmediate(resolve))
  const answered = await cache(async () => { calls++; return limited })
  assert.deepEqual([answered[0].status, answered[0].stale, answered[0].windows[0].usedPercent], ['ok', true, 30], 'the rate-limited refresh kept the last good reading')
  assert.equal(calls, 2)
})

test('a read never waits on a slow provider unless it asks to, and then only as long as it asked', async () => {
  const cache = createSeatUsageCache({ ttlMs: 60_000 })
  let finish
  const slow = () => new Promise(resolve => { finish = () => resolve([{ harness: 'codex', status: 'ok', windows: [] }]) })
  let t = Date.now()
  assert.equal(await cache(slow, { waitMs: 0 }), null, 'nothing held yet: no reading, and no wait')
  assert.ok(Date.now() - t < 50)
  t = Date.now()
  assert.equal(await cache(slow, { waitMs: 100 }), null, 'a bounded wait gives up at its bound')
  assert.ok(Date.now() - t >= 90 && Date.now() - t < 500, `${Date.now() - t}ms`)
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await cache(slow, { waitMs: 0 }))[0].status, 'ok', 'the background refresh is what the next read gets')
})

test('Muse: an API-key login that cannot read usage says so, and the JSON line is found after a notice', async () => {
  const notLoggedIn = async () => ({ ok: false, stdout: '', stderr: 'muse usage: not logged in: run `muse login` first\n' })
  const [seat] = await collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: notLoggedIn, now: () => NOW } })
  assert.deepEqual([seat.harness, seat.status, seat.reason], ['muse', 'unknown', 'muse usage needs a `muse login` session (an API-key login cannot read usage)'])
  const withNotice = async () => ({ ok: true, stdout: 'A newer muse is available.\n' + JSON.stringify({ allowance: { tier: 'pro', window: { usedPercent: 40, resetsAtMs: NOW + 3600_000 } } }) + '\n' })
  const [read] = await collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: withNotice, now: () => NOW } })
  assert.deepEqual([read.status, read.windows[0].usedPercent], ['ok', 40])
})

// Real `muse usage --json` output captured on the Mini, 2026-11-29: the same
// subscription alternated between these two within a minute.
const MUSE_READING = '{"schemaVersion":1,"allowance":{"tier":"Muse Code Power Usage","window":{"usedPercent":0,"resetsAtMs":1795998342000},"weekly":{"usedPercent":72,"resetsAtMs":1795996800000},"asOfMs":1795980356824,"source":"server"},"reason":null,"hint":null}\n'
const MUSE_NO_DATA = '{"schemaVersion":1,"allowance":null,"reason":"server_sent_no_usage","hint":"the server sent no usage data for this subscription; this can happen before your first use in a new window"}\n'

test('Muse: a no-data answer is not a reading of zero; the cache answers it from the last good one', async () => {
  const muse = stdout => collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: async () => ({ ok: true, stdout, stderr: '' }), now: () => NOW } }).then(seats => seats[0])
  const good = await muse(MUSE_READING)
  assert.deepEqual([good.status, good.windows.map(w => w.usedPercent)], ['ok', [0, 72]])
  const none = await muse(MUSE_NO_DATA)
  assert.deepEqual([none.status, none.reason], ['unknown', "Muse's server sent no usage data this time"])
  let clock = NOW
  const cache = createSeatUsageCache({ ttlMs: 60_000, now: () => clock })
  await cache(async () => [good])
  clock += 120_000
  await cache(async () => [none])
  await new Promise(resolve => setImmediate(resolve))
  const answered = await cache(async () => [none], { waitMs: 0 })
  assert.deepEqual([answered[0].status, answered[0].stale, answered[0].windows[1].usedPercent], ['ok', true, 72])
})

test('Muse: output that will not parse says what it was', async () => {
  const [seat] = await collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: async () => ({ ok: true, stdout: 'Updating muse…\n{"schemaVersion":', stderr: '' }), now: () => NOW } })
  assert.equal(seat.status, 'unknown')
  assert.match(seat.reason, /^muse usage --json returned unparsable output \(exit 0, 32 characters: "Updating muse… \{\\"schemaVersion\\":"\)$/)
})
