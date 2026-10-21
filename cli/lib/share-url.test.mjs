/**
 * `tlda project share` prints a token-login link only for a destination that
 * gates by token, and asks the destination which it is.
 *
 * Measured 2026-10-21: the testing server answers `/api/auth/me` with 200 and
 * `dev: true` to a request carrying no credential (token gating off), while the
 * pic server answers 401 (gating on). `share` printed a token-login URL for
 * both. Skip: "in servers that don't use token auth maybe don't use fking
 * tokens in share".
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectAuthMode, shareLinkFor, selectDocShareBase, viewerUrl } from './share-url.mjs'

const BASE = 'https://tlda.example.test'
const answer = (status, body) => async () => ({ status, json: async () => body })

test('a server that admits an uncredentialed request does not gate by token: the mode is open', async () => {
  const mode = await detectAuthMode(BASE, { fetchImpl: answer(200, { presenter: true, publisher: true, dev: true }) })
  assert.equal(mode.mode, 'open')
  assert.equal(mode.dev, true)
})

test('a server that answers 401 to an uncredentialed request gates by token', async () => {
  const mode = await detectAuthMode(BASE, { fetchImpl: answer(401, { error: 'Unauthorized' }) })
  assert.equal(mode.mode, 'token')
})

test('a 401 that is not tlda\'s, or a 200 that is not tlda\'s, is unknown, so no credential link', async () => {
  const proxy = await detectAuthMode(BASE, { fetchImpl: async () => ({ status: 401, json: async () => { throw new Error('not json') } }) })
  assert.equal(proxy.mode, 'unknown')
  const otherApp = await detectAuthMode(BASE, { fetchImpl: answer(401, { message: 'login required' }) })
  assert.equal(otherApp.mode, 'unknown')
  const html = await detectAuthMode(BASE, { fetchImpl: async () => ({ status: 200, json: async () => { throw new Error('not json') } }) })
  assert.equal(html.mode, 'unknown')
  const gated200 = await detectAuthMode(BASE, { fetchImpl: answer(200, { presenter: true, dev: false }) })
  assert.equal(gated200.mode, 'unknown')
  for (const m of [proxy, otherApp, html, gated200]) {
    assert.equal(shareLinkFor({ base: BASE, docName: 'p', mode: m.mode, readToken: 'rt_secret' }).credential, false)
  }
})

test('no answer, or another status, is unknown; it is not read as open', async () => {
  const down = await detectAuthMode(BASE, { fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal(down.mode, 'unknown')
  assert.match(down.error, /ECONNREFUSED/)
  const odd = await detectAuthMode(BASE, { fetchImpl: answer(502, null) })
  assert.equal(odd.mode, 'unknown')
  assert.equal(odd.status, 502)
})

test('open mode: the plain project URL, with no token in it, even when a read token exists', () => {
  const link = shareLinkFor({ base: BASE, docName: 'quality-assurance-deck', mode: 'open', readToken: 'rt_secret' })
  assert.equal(link.url, `${BASE}/?project=quality-assurance-deck`)
  assert.equal(link.credential, false)
  assert.doesNotMatch(link.url, /rt_secret|token=|auth\/login/)
  assert.equal(shareLinkFor({ base: BASE, docName: null, mode: 'open' }).url, `${BASE}/`)
})

test('token mode keeps the existing token-login link, and needs the read token', () => {
  const link = shareLinkFor({ base: BASE, docName: 'paper', mode: 'token', readToken: 'rt_secret' })
  assert.equal(link.url, `${BASE}/auth/login?token=rt_secret&redirect=${encodeURIComponent('/?project=paper')}`)
  assert.equal(link.credential, true)
  const none = shareLinkFor({ base: BASE, docName: 'paper', mode: 'token', readToken: null })
  assert.equal(none.url, null)
  assert.match(none.error, /token login and no read token/)
})

test('unknown mode never fabricates a credential link', () => {
  const link = shareLinkFor({ base: BASE, docName: 'paper', mode: 'unknown', readToken: 'rt_secret', reason: 'no response in 10s' })
  assert.equal(link.url, `${BASE}/?project=paper`)
  assert.equal(link.credential, false)
  assert.doesNotMatch(link.url, /rt_secret|auth\/login/)
  assert.match(link.warning, /no response in 10s/)
  assert.match(link.warning, /no token link/)
})

test('a configured remote server is the destination, not the local box: its mode decides, not the local token', async () => {
  // The CLI points at a remote server; the local machine has a read token and a
  // Tailscale address. The share base is the remote origin, and the mode comes
  // from asking that origin, which here does not gate.
  const sel = selectDocShareBase({ serverUrl: 'https://tlda.cormorant.example', port: '443', tailscaleIp: '100.64.0.9', hasTls: true })
  assert.equal(sel.kind, 'configured')
  assert.equal(sel.base, 'https://tlda.cormorant.example')
  const asked = []
  const mode = await detectAuthMode(sel.base, { fetchImpl: async (url) => { asked.push(url); return { status: 200, json: async () => ({ dev: true }) } } })
  assert.deepEqual(asked, ['https://tlda.cormorant.example/api/auth/me'])
  const link = shareLinkFor({ base: sel.base, docName: 'paper', mode: mode.mode, readToken: 'local_rt' })
  assert.equal(link.url, 'https://tlda.cormorant.example/?project=paper')
  assert.doesNotMatch(link.url, /local_rt/)
})

test('a local server reached over Tailscale that gates by token gets the token link at the Tailscale base', async () => {
  const sel = selectDocShareBase({ serverUrl: 'http://127.0.0.1:3100', port: '3100', tailscaleIp: '100.64.0.9', hasTls: true })
  assert.equal(sel.kind, 'tailscale')
  const mode = await detectAuthMode(sel.base, { fetchImpl: answer(401, { error: 'Unauthorized' }) })
  const link = shareLinkFor({ base: sel.base, docName: 'paper', mode: mode.mode, readToken: 'rt_secret' })
  assert.equal(link.url, `https://100.64.0.9:3100/auth/login?token=rt_secret&redirect=${encodeURIComponent('/?project=paper')}`)
})

test('viewerUrl is the ordinary destination: origin plus the project query', () => {
  assert.equal(viewerUrl('https://h.example/', 'x'), 'https://h.example/?project=x')
  assert.equal(viewerUrl('https://h.example', null), 'https://h.example/')
})
