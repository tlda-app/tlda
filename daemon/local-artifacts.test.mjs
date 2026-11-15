import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import test from 'node:test'
import { createMachineRpc } from './machine-rpc.mjs'
import { MATERIALIZATION_MAX_BYTES } from '../shared/inbox-reference-materialization.mjs'

const { createLocalArtifacts } = await import(process.env.TLDA_ATTACHMENT_TEST_ENTRY
  ? pathToFileURL(process.env.TLDA_ATTACHMENT_TEST_ENTRY).href : './local-artifacts.mjs')
const turn = () => new Promise(resolve => setImmediate(resolve))
const bytes = Buffer.from('same request, recovered attachment\n')
const sha256 = createHash('sha256').update(bytes).digest('hex')

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-download-retry-'))
  const refs = join(root, 'refs')
  const previous = process.env.TLDA_INBOX_REFS_DIR
  process.env.TLDA_INBOX_REFS_DIR = refs
  t.after(() => {
    if (previous === undefined) delete process.env.TLDA_INBOX_REFS_DIR
    else process.env.TLDA_INBOX_REFS_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  const sent = []
  const dbPath = join(root, 'executions.sqlite')
  const rpc = createMachineRpc({ sendMsg: message => sent.push(message), executionDbPath: dbPath })
  rpc.register(createLocalArtifacts({ getFleetServerUrl: () => 'http://example.invalid' }).handlers)
  const db = new Database(dbPath, { readonly: true })
  t.after(() => db.close())
  const request = { type: 'rpc', id: 'attachment-1', op: 'materialize-attachment',
    event_id: 'event-1', attachment_id: '0', source_agent: 'fleet:sender',
    url: '/attachment.txt', name: 'attachment.txt', size: bytes.length, sha256 }
  const persisted = () => db.prepare('SELECT status, reply FROM daemon_rpc_executions WHERE request_id = ?').get(request.id)
  return { root, refs, sent, rpc, request, persisted }
}

test('download faults remain one running durable execution, yield with capped backoff, and same-id resends join', async t => {
  const h = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 })
  syncBuiltinESMExports()
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports() })
  const attempts = []
  const signals = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://example.invalid/attachment.txt')
    attempts.push(Date.now()); signals.push(options.signal)
    if (attempts.length === 1) throw new DOMException('download timed out', 'TimeoutError')
    if (attempts.length === 2) throw new TypeError('connection reset')
    if (attempts.length === 3) return { ok: true, headers: new Headers(), arrayBuffer: async () => { throw new TypeError('body interrupted') } }
    if (attempts.length < 7) return new Response('temporarily unavailable', { status: 503 })
    return new Response(bytes)
  })
  const first = h.rpc.handleRpc(h.request)
  await turn()
  const duplicate = h.rpc.handleRpc(h.request)
  await turn()
  for (const ms of [1000, 2000, 4000, 8000, 10000, 10000]) {
    assert.deepEqual(h.sent, [], 'no terminal reply while the download is retrying')
    assert.deepEqual(h.persisted(), { status: 'running', reply: null })
    assert.equal(existsSync(h.refs), false, 'no file effects before complete validated bytes')
    const count = attempts.length
    t.mock.timers.tick(ms - 1); await turn()
    assert.equal(attempts.length, count, 'retry yields for its full backoff')
    t.mock.timers.tick(1); await turn()
  }
  await Promise.all([first, duplicate])
  assert.deepEqual(attempts.map(n => n - attempts[0]), [0, 1000, 3000, 7000, 15000, 25000, 35000])
  assert.equal(new Set(signals).size, 7, 'every attempt gets its own timeout signal')
  assert.equal(h.sent.length, 2)
  assert.deepEqual(h.sent[0], h.sent[1])
  assert.equal(h.sent[0].result.sha256, sha256)
  assert.deepEqual(readFileSync(h.sent[0].result.localPath), bytes)
  assert.equal(h.persisted().status, 'terminal')
  await h.rpc.handleRpc(h.request)
  assert.equal(attempts.length, 7, 'settled same-id request replays the success without another download')
})

for (const [name, patch, response, expected] of [
  ['404', {}, () => new Response('gone', { status: 404 }), /HTTP 404/],
  ['declared size mismatch', { size: bytes.length + 1 }, () => new Response(bytes), /size mismatch/],
  ['declared zero size mismatch', { size: 0 }, () => new Response(bytes), /size mismatch/],
  ['checksum mismatch', { sha256: 'wrong' }, () => new Response(bytes), /sha256 mismatch/],
  ['oversized header', {}, () => new Response(bytes, { headers: { 'content-length': String(MATERIALIZATION_MAX_BYTES + 1) } }), /exceeds max size/],
]) test(`${name} is terminal and cannot become a cached transient failure`, async t => {
  const h = setup(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => response())
  const request = { ...h.request, ...patch }
  await h.rpc.handleRpc(request)
  assert.match(h.sent[0].error, expected)
  assert.equal(h.persisted().status, 'terminal')
  assert.equal(existsSync(h.refs), false)
  await h.rpc.handleRpc(request)
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(h.sent[0], h.sent[1])
})

test('filesystem failure after download stays terminal', async t => {
  const h = setup(t)
  writeFileSync(h.refs, 'not a directory')
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(bytes))
  await h.rpc.handleRpc(h.request)
  assert.match(h.sent[0].error, /ENOTDIR/)
  await h.rpc.handleRpc(h.request)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(readFileSync(h.refs, 'utf8'), 'not a directory')
})

test('absent declared size remains supported', async t => {
  const h = setup(t)
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes))
  await h.rpc.handleRpc({ ...h.request, size: null })
  assert.deepEqual(readFileSync(h.sent[0].result.localPath), bytes)
})

test('real HTTP connection loss and a stalled body recover within the original RPC', { timeout: 25000 }, async t => {
  const h = setup(t)
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    if (requests === 1) { req.socket.destroy(); return }
    if (requests === 2) {
      res.writeHead(200)
      res.write('incomplete body') // The handler's ten-second signal must abort this read.
      return
    }
    res.end(bytes)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const request = { ...h.request, server_url: `http://127.0.0.1:${server.address().port}` }
  await h.rpc.handleRpc(request)
  assert.equal(requests, 3)
  assert.equal(h.sent.length, 1)
  assert.deepEqual(readFileSync(h.sent[0].result.localPath), bytes)
  assert.equal(h.persisted().status, 'terminal')
})
