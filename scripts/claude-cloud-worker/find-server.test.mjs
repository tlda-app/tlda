import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { probeHealth, resolveFleetServer } from './find-server.mjs'
import { cloudJoinSettings, findServer } from './join.mjs'

const peer = (name, { online = true, tags } = {}) => ({ HostName: name, DNSName: `${name}.example-tailnet.ts.net.`, Online: online, ...(tags ? { Tags: tags } : {}) })
const status = (...peers) => async () => ({ BackendState: 'Running', Peer: Object.fromEntries(peers.map((p, i) => [`nodekey:${i}`, p])) })
const now = () => new Date('2026-12-05T03:04:05Z')
// A probe that answers from a table and records who it asked.
function probes(table) {
  const asked = []
  return { asked, probe: async origin => { asked.push(origin); return table[origin] || { ok: false, answer: 'ECONNREFUSED' } } }
}

test('TLDA_FLEET_SERVER is the answer and nothing is probed', async () => {
  const { asked, probe } = probes({})
  const found = await resolveFleetServer({ env: { TLDA_FLEET_SERVER: 'https://tlda.example.ts.net' }, readStatus: async () => { throw new Error('not read') }, probe })
  assert.deepEqual(found, { server: 'https://tlda.example.ts.net', source: 'TLDA_FLEET_SERVER' })
  assert.deepEqual(asked, [])
  await assert.rejects(resolveFleetServer({ env: { TLDA_FLEET_SERVER: 'https://tlda.example.ts.net/' } }), /not an origin/)
})

test('an earlier tagged server and a new untagged one both answering is a refusal naming both', async () => {
  // A tailnet whose first tlda server was tagged tag:tlda-server; the new one,
  // made with an untagged key, came up beside it. Preferring the tag returned
  // the earlier server without a word.
  const { asked, probe } = probes({
    'https://tlda-old.example-tailnet.ts.net': { ok: true, answer: 'ok:true' },
    'https://tlda-new.example-tailnet.ts.net': { ok: true, answer: 'ok:true' },
  })
  await assert.rejects(resolveFleetServer({ env: {}, now, probe, readStatus: status(
    peer('tlda-old', { tags: ['tag:tlda-server'] }), peer('tlda-new'), peer('laptop')) }),
  /more than one tlda server answered at 03:04:05Z \(https:\/\/tlda-old\.example-tailnet\.ts\.net, https:\/\/tlda-new\.example-tailnet\.ts\.net\); TLDA_FLEET_SERVER, when set, chooses one/)
  assert.deepEqual(asked.sort(), ['https://laptop.example-tailnet.ts.net', 'https://tlda-new.example-tailnet.ts.net', 'https://tlda-old.example-tailnet.ts.net'])
})

test('every online peer is probed, and the one that answers health is the server', async () => {
  const { asked, probe } = probes({ 'https://tlda.example-tailnet.ts.net': { ok: true, answer: 'ok:true' } })
  const found = await resolveFleetServer({ env: {}, now, probe, readStatus: status(peer('tlda'), peer('laptop'), peer('phone', { online: false })) })
  assert.deepEqual(found, { server: 'https://tlda.example-tailnet.ts.net', source: 'probe of every online peer' })
  assert.deepEqual(asked.sort(), ['https://laptop.example-tailnet.ts.net', 'https://tlda.example-tailnet.ts.net'])
})

test('a failure names the peers and each answer', async () => {
  const { probe } = probes({ 'https://tlda-fly-2.example-tailnet.ts.net': { ok: false, answer: 'HTTP 502, not JSON: "Bad Gateway"' } })
  await assert.rejects(resolveFleetServer({ env: {}, now, probe, readStatus: status(peer('tlda-fly', { online: false }), peer('tlda-fly-2')) }),
    { message: 'no tlda server found on the tailnet at 03:04:05Z. Seen: 2 peers, 1 online; offline: tlda-fly.example-tailnet.ts.net; GET /api/health: tlda-fly-2.example-tailnet.ts.net → HTTP 502, not JSON: "Bad Gateway"' })
  await assert.rejects(resolveFleetServer({ env: {}, now, probe, readStatus: status() }),
    { message: 'no tlda server found on the tailnet at 03:04:05Z. Seen: 0 peers, 0 online' })
  await assert.rejects(resolveFleetServer({ env: {}, now, probe, readStatus: async () => ({ BackendState: 'NeedsLogin' }) }), /not on the tailnet \(tailscale BackendState "NeedsLogin"\)/)
  const two = probes({ 'https://a.example-tailnet.ts.net': { ok: true, answer: 'ok:true' }, 'https://b.example-tailnet.ts.net': { ok: true, answer: 'ok:true' } })
  await assert.rejects(resolveFleetServer({ env: {}, now, probe: two.probe, readStatus: status(peer('a'), peer('b')) }), /more than one tlda server answered .*https:\/\/a\.example-tailnet\.ts\.net, https:\/\/b\.example-tailnet\.ts\.net/)
})

test('probeHealth accepts only ok:true', async t => {
  const server = createServer((request, response) => {
    if (request.url === '/ok/api/health') return response.end('{"ok":true}')
    if (request.url === '/no/api/health') return response.end('{"ok":false}')
    response.statusCode = 404; response.end('nope')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  assert.deepEqual(await probeHealth(`${base}/ok`), { ok: true, answer: 'ok:true' })
  assert.deepEqual(await probeHealth(`${base}/no`), { ok: false, answer: 'HTTP 200, ok:false' })
  assert.deepEqual(await probeHealth(`${base}/x`), { ok: false, answer: 'HTTP 404, not JSON: "nope"' })
  assert.equal((await probeHealth('http://127.0.0.1:1')).ok, false)
})

test('a cloud session joins with TS_AUTHKEY alone: no server or machine configured', async () => {
  const settings = cloudJoinSettings({ CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'session_01AbCdEfGhIjKlMnOpQrStUv' })
  assert.equal(settings.server, null)
  assert.equal(settings.machine, 'claude-cloud')
  assert.throws(() => cloudJoinSettings({ CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'session_01AbCdEfGhIjKlMnOpQrStUv', TLDA_FLEET_SERVER: 'tlda' }), /TLDA_FLEET_SERVER as an origin \(got "tlda"\)/)
  // Discovery is asked again while the tailnet comes up, then reports its last answer.
  let clock = 0, calls = 0
  const tick = { now: () => clock, sleep: async ms => { clock += ms } }
  assert.equal(await findServer({ ...tick, waitMs: 5000, resolve: async () => { if (++calls < 3) throw new Error('not yet'); return { server: 'https://s.example-tailnet.ts.net' } } }), 'https://s.example-tailnet.ts.net')
  clock = 0
  await assert.rejects(findServer({ ...tick, waitMs: 3000, resolve: async () => { throw new Error('no tlda server found') } }), { message: 'no tlda server found (asked for 3s)' })
})
