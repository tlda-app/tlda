import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { collectSeatUsage, createSeatUsageCache } from './provider-usage.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => JSON.stringify(body),
})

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
    if (url.includes('/v1/messages')) {
      // Setup-token header fallback: returns unified rate-limit headers for team.
      return response(200, { id: 'msg_1' }, {
        'anthropic-ratelimit-unified-5h-utilization': '0.25',
        'anthropic-ratelimit-unified-5h-reset': String(Math.floor((NOW + 7_200_000) / 1000)),
        'anthropic-ratelimit-unified-7d-utilization': '0.62',
        'anthropic-ratelimit-unified-7d-reset': String(Math.floor((NOW + 86_400_000) / 1000)),
      })
    }
    if (headers.Authorization === 'Bearer default-login') {
      return response(200, { five_hour: { utilization: 40, resets_at: '2026-11-29T14:00:00Z' }, seven_day: { utilization: 10, resets_at: '2026-12-02T00:00:00Z' } })
    }
    // A setup-token login lacks user:profile scope on /api/oauth/usage.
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
  assert.equal(by['claude:team'].status, 'ok')
  assert.deepEqual(by['claude:team'].windows, [
    { name: '5h', usedPercent: 25, resetsAtMs: NOW + 7_200_000 },
    { name: 'weekly', usedPercent: 62, resetsAtMs: NOW + 86_400_000 },
  ])
  assert.deepEqual([by['claude:max'].status, by['claude:max'].reason], ['unknown', 'no Claude login found where a launch reads it'])
  assert.deepEqual([by.agy.status, by.agy.reason], ['unknown', 'no agy login found where a launch reads it'])
  assert.ok(asked.some(([url, auth]) => url.endsWith('wham/usage') && auth === 'Bearer codex-token'))
  assert.ok(asked.some(([url, auth]) => url.endsWith('/v1/messages') && auth === 'Bearer setup-token-team'))
  assert.equal(JSON.stringify(seats).includes('codex-token'), false, 'no credential leaves the module')
  assert.equal(JSON.stringify(seats).includes('setup-token-team'), false, 'no credential leaves the module')
})

test('setup-token Haiku probe degrades to unknown without headers and is throttled by claudeProbeMinIntervalMs', async t => {
  const { root, config } = machine(t)
  // Without agentConfigDir (cwd=null), configured Claude accounts are STILL collected!
  const laneLessConfig = { accounts: config.accounts }
  let probeCalls = 0
  let clock = NOW
  const fetchFn = async (url) => {
    if (url.includes('/v1/messages')) {
      probeCalls++
      return response(200, { id: 'msg_1' }, {
        'anthropic-ratelimit-unified-7d-utilization': '0.45',
        'anthropic-ratelimit-unified-7d-reset': String(Math.floor((NOW + 86_400_000) / 1000)),
      })
    }
    return response(403, { error: 'scope' })
  }
  const cache = createSeatUsageCache({ ttlMs: 60_000, now: () => clock })
  const first = await cache(prev => collectSeatUsage({
    config: laneLessConfig, home: root, env: {}, installed: { claude: true }, previousByKey: prev,
    deps: { fetchFn, run: async () => ({ ok: false }), now: () => clock },
  }))
  const team1 = first.find(s => s.harness === 'claude' && s.account === 'team')
  assert.equal(team1.status, 'ok')
  assert.equal(team1.windows[0].usedPercent, 45)
  assert.equal(probeCalls, 1)

  // After 2 minutes (past 60s TTL, within 5m probe throttle), /v1/messages is NOT re-probed.
  clock += 120_000
  await cache(prev => collectSeatUsage({
    config: laneLessConfig, home: root, env: {}, installed: { claude: true }, previousByKey: prev,
    deps: { fetchFn, run: async () => ({ ok: false }), now: () => clock },
  }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(probeCalls, 1, 'Haiku fallback is throttled within 5m window')

  // When /v1/messages returns no rate-limit headers, setup-token degrades to unknown.
  const noHeaderSeats = await collectSeatUsage({
    config: laneLessConfig, home: root, env: {}, installed: { claude: true },
    deps: { fetchFn: async () => response(403, { error: 'scope' }), run: async () => ({ ok: false }), now: () => NOW },
  })
  const teamUnknown = noHeaderSeats.find(s => s.harness === 'claude' && s.account === 'team')
  assert.deepEqual([teamUnknown.status, teamUnknown.reason], ['unknown', 'this login cannot read usage (HTTP 403)'])
})

test('agy splits Gemini and 3p (Claude/GPT) quota groups into separate seats from one fetch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'seat-usage-agy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'agy-secret', expiry: '2099-01-01T00:00:00Z' } }))
  let fetches = 0
  const fetchFn = async () => {
    fetches++
    return response(200, {
      quotaSummary: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', refreshWindowLabel: '5h', remainingFraction: 1, resetTime: '2026-11-29T17:00:00Z' },
              { bucketId: 'gemini-weekly', refreshWindowLabel: 'weekly', remainingFraction: 0.95, resetTime: '2026-12-06T00:00:00Z' },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-5h', refreshWindowLabel: '5h', remainingFraction: 0.72, resetTime: '2026-11-29T17:00:00Z' },
              { bucketId: '3p-weekly', refreshWindowLabel: 'weekly', remainingFraction: 0.8865, resetTime: '2026-12-06T00:00:00Z' },
            ],
          },
        ],
      },
    })
  }
  const seats = await collectSeatUsage({
    home: root, env: { ANTIGRAVITY_APP_DATA_DIR: root }, installed: { agy: true },
    deps: { fetchFn, now: () => NOW },
  })
  assert.equal(fetches, 1)
  const gem = seats.find(s => s.harness === 'agy' && !s.account)
  const thirdParty = seats.find(s => s.harness === 'agy' && s.account === '3p')
  assert.deepEqual(gem.windows.map(w => [w.name, w.usedPercent]), [['5h', 0], ['weekly', 5]])
  assert.deepEqual(thirdParty.windows.map(w => [w.name, w.usedPercent]), [['5h', 28], ['weekly', 11]])
  assert.equal(JSON.stringify(seats).includes('agy-secret'), false)
})

test('agy usage --json parses both Gemini and 3p (Claude/GPT) buckets without reading any token file', async () => {
  const run = async (command, args) => (command === 'agy' && args?.[0] === 'usage'
    ? {
        ok: true,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4864, reset_time: '2026-12-08T06:03:52Z' },
                    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9031, reset_time: '2026-12-04T02:23:10Z' },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  buckets: [
                    { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.8663, reset_time: '2026-12-06T15:17:04Z' },
                    { id: '3p-5h', window: '5h', remaining_fraction: 0.8115, reset_time: '2026-12-04T04:47:02Z' },
                  ],
                },
              ],
            },
          },
        }),
      }
    : { ok: false })
  const seats = await collectSeatUsage({ installed: { agy: true }, deps: { run, now: () => NOW } })
  const gem = seats.find(s => s.harness === 'agy' && !s.account)
  const thirdParty = seats.find(s => s.harness === 'agy' && s.account === '3p')
  assert.equal(gem.source, 'agy usage --json')
  assert.deepEqual(gem.windows.map(w => [w.name, w.usedPercent]), [['5h', 10], ['weekly', 51]])
  assert.deepEqual(thirdParty.windows.map(w => [w.name, w.usedPercent]), [['5h', 19], ['weekly', 13]])
})

test('persisted last-good cache survives a restart when Muse returns server_sent_no_usage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'seat-usage-persist-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const persistPath = join(root, 'seat-usage-cache.json')
  const good = [{ harness: 'muse', account: null, label: 'Muse', status: 'ok', windows: [{ name: 'weekly', usedPercent: 42, resetsAtMs: NOW + 86_400_000 }], observedAt: NOW }]
  const cache1 = createSeatUsageCache({ ttlMs: 60_000, persistPath, now: () => NOW })
  await cache1(async () => good)

  // Simulate daemon restart 10 minutes later where Muse sends no usage data.
  const later = NOW + 10 * 60_000
  const cache2 = createSeatUsageCache({ ttlMs: 60_000, persistPath, now: () => later })
  const res = await cache2(async () => [{ harness: 'muse', account: null, status: 'unknown', reason: "Muse's server sent no usage data this time", observedAt: later }])
  assert.deepEqual([res[0].status, res[0].stale, res[0].windows[0].usedPercent, res[0].observedAt], ['ok', true, 42, NOW])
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
    assert.deepEqual(commands, [['agy', 'usage', '--json'], ['security', 'find-generic-password', '-s', 'gemini']])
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
