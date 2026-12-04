import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import { constants } from 'node:http2'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalArtifacts } from './local-artifacts.mjs'
import { loadLocallyBoundProjects } from './locally-bound-projects.mjs'
import { createDaemonApi, observeDaemonHttp2 } from './server-http.mjs'

const origin = 'https://daemon.example.invalid'
const created = channel('http2.client.stream.created')
const failed = channel('http2.client.stream.error')

// The transport stays sick for the lifetime of a session. It never opens a
// socket. It can record a POST as accepted before losing the acknowledgement.
function fixture(t, options = {}) {
  const calls = [], logs = [], sessions = []
  let time = 0
  const recovery = observeDaemonHttp2({ servers: [origin], now: () => time, log: { warn: line => logs.push(line) }, ...(options.forceDestroyMs !== undefined ? { forceDestroyMs: options.forceDestroyMs } : {}) })
  t.after(() => recovery.close())

  function newSession() {
    const session = new EventEmitter()
    Object.assign(session, { originSet: [origin], closed: false, destroyed: false, closeCalls: 0, destroyCalls: 0 })
    session.close = callback => {
      session.once('close', callback)
      session.closeCalls++
      session.closed = true
      // Destruction and the session close event are asynchronous in Node.
      setImmediate(() => { session.destroyed = true; session.emit('close') })
    }
    session.destroy = () => {
      session.destroyCalls++
      session.closed = true
      session.destroyed = true
      session.emit('close')
    }
    sessions.push(session)
    return session
  }
  function stream(session, url = origin, authority) {
    const request = new EventEmitter()
    request.session = session
    const { protocol, host } = new URL(url)
    created.publish({ stream: request, headers: { ':scheme': protocol.slice(0, -1), ':authority': authority ?? host } })
    return request
  }
  function reset(request, code = constants.NGHTTP2_ENHANCE_YOUR_CALM) {
    // Node detaches the stream from its session before publishing the error.
    request.session = undefined
    request.rstCode = code
    const cause = Object.assign(new Error('Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM'), { code: 'ERR_HTTP2_STREAM_ERROR' })
    failed.publish({ stream: request, error: cause })
    request.emit('close')
    return new TypeError('fetch failed', { cause })
  }
  async function fetch(url, init = {}) {
    const session = sessions.at(-1)?.destroyed === false ? sessions.at(-1) : newSession()
    assert.equal(session.closed, false, 'a retry used a draining session')
    const request = stream(session)
    calls.push({url, method:init.method || 'GET', signal:init.signal, session})
    if (sessions.length === 1 && options.bodyReset) {
      return { ok: true, json: async () => { throw new TypeError('terminated', { cause: reset(request) }) } }
    }
    if (sessions.length === 1 || options.alwaysFails) throw reset(request)
    request.emit('close')
    return Response.json({ name: 'paper', url: '/fixture-upload' })
  }
  return { recovery, calls, logs, sessions, newSession, stream, reset, fetch, advance: ms => { time += ms } }
}

function loadMetadata(f, timeoutMs = 5000) {
  const warnings = []
  const api = createDaemonApi({ server: origin, token: null, fetchImpl: f.fetch })
  return loadLocallyBoundProjects({
    boundProjectNames: () => ['paper'], timeoutMs,
    waitForMetadataRetry: f.recovery.waitForMetadataRetry,
    fetchProject: (name, { signal }) => api('GET', '/api/projects/' + name, null, { signal, requireJson: true }),
    sendWarning: warning => warnings.push(warning),
    log: { warn() {} },
  }).then(projects => ({ projects, warnings }))
}

test('metadata loader backs off then reads the fresh session once under the same deadline', async t => {
  const f = fixture(t)
  const start = performance.now()
  const {projects, warnings} = await loadMetadata(f)
  assert.equal(projects[0].name, 'paper')
  assert.deepEqual(warnings, [])
  assert.ok(performance.now() - start >= 975)
  assert.equal(f.calls.length, 2)
  assert.notEqual(f.calls[0].session, f.calls[1].session)
  assert.equal(f.calls[0].signal, f.calls[1].signal)
  assert.equal(f.logs.length, 1)
})

test('persistent pressure returns the original loader warning after two attempts; retirement is rate-limited per origin', async t => {
  const f = fixture(t, { alwaysFails: true })
  const {projects, warnings} = await loadMetadata(f)
  assert.deepEqual(projects, [])
  assert.equal(warnings.length, 1)
  assert.equal(f.calls.length, 2)
  assert.equal(f.sessions[1].closeCalls, 0)
  assert.equal((await loadMetadata(f)).warnings.length, 1)
  assert.equal(f.calls.length, 3)
  f.advance(30_000)
  assert.equal((await loadMetadata(f)).warnings.length, 1)
  assert.equal(f.calls.length, 5)
  assert.equal(f.logs.length, 2)
})

test('ambiguous upload fails once without replay; sibling stream finishes before retirement', async t => {
  const f = fixture(t)
  const old = f.newSession()
  const sibling = f.stream(old)
  t.mock.method(globalThis, 'fetch', f.fetch)
  const dir = mkdtempSync(join(tmpdir(), 'daemon-http2-upload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'sample.txt')
  writeFileSync(path, 'sample')
  const { handlers } = createLocalArtifacts({ getServerUrl: () => origin })
  await assert.rejects(handlers['resolve-file']({ path }), /ERR_HTTP2_STREAM_ERROR/)
  assert.deepEqual(f.calls.map(call => call.method), ['POST'])
  assert.equal(old.closeCalls, 0)
  sibling.emit('close')
  await new Promise(resolve => old.once('close', resolve))
  assert.equal(old.closeCalls, 1)
  assert.equal(f.calls.length, 1)
  assert.equal((await loadMetadata(f)).projects.length, 1)
  assert.deepEqual(f.calls.map(call => call.method), ['POST', 'GET'])
})

test('deadline during drain or backoff omits metadata without dispatching again', async t => {
  const f = fixture(t)
  const sibling = f.stream(f.newSession())
  assert.equal((await loadMetadata(f, 25)).warnings.length, 1)
  assert.equal(f.calls.length, 1)
  sibling.emit('close')
  const second = fixture(t)
  f.recovery.close()
  assert.equal((await loadMetadata(second, 25)).warnings.length, 1)
  assert.equal(second.calls.length, 1)
})

test('unrelated errors, authorities, shared peers and an uncorrelated fetch error cause no recovery', async t => {
  const f = fixture(t)
  const session = f.newSession()
  f.reset(f.stream(session), constants.NGHTTP2_CANCEL)
  f.reset(f.stream(session, 'https://elsewhere.invalid'))
  session.originSet.push('https://other.invalid')
  f.reset(f.stream(session))
  const error = Object.assign(new Error('NGHTTP2_ENHANCE_YOUR_CALM'), { code: 'ERR_HTTP2_STREAM_ERROR' })
  assert.equal(await f.recovery.waitForMetadataRetry(error, new AbortController().signal), false)
  assert.equal(session.closeCalls,0)
  assert.equal(f.logs.length,0)
})

test('a response-body reset can retry metadata; malformed JSON alone omits the project without replay', async t => {
  const f = fixture(t, { bodyReset: true })
  assert.equal((await loadMetadata(f)).projects.length, 1)
  assert.equal(f.calls.length, 2)

  let count = 0
  f.fetch = async () => { count++; return new Response('{"truncated":') }
  const result = await loadMetadata(f)
  assert.deepEqual(result.projects, [])
  assert.equal(result.warnings.length, 1)
  assert.equal(count, 1)
  // Preserve the existing optional-JSON behavior on ordinary daemon API calls.
  const api = createDaemonApi({ server: origin, token: null, fetchImpl: f.fetch })
  assert.deepEqual(await api('POST', '/fixture', { name: 'sample' }), {})
  assert.equal(count, 2)
})

test('materialization uses its existing download backoff and writes the recovered bytes', async t => {
  const f = fixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'daemon-http2-download-'))
  const previous = process.env.TLDA_INBOX_REFS_DIR
  process.env.TLDA_INBOX_REFS_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.TLDA_INBOX_REFS_DIR
    else process.env.TLDA_INBOX_REFS_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const bytes = Buffer.from('recovered attachment')
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    await f.fetch(url, init)
    return new Response(bytes)
  })
  const { handlers } = createLocalArtifacts({ getFleetServerUrl: () => origin })
  const result = await handlers['materialize-attachment']({
    event_id: 'synthetic-44', event_timestamp: '2026-11-27T00:00:00Z',
    attachment_id: '0', source_agent: 'synthetic', name: 'test.txt',
    url: '/attachment.txt', size: bytes.length,
  })
  assert.deepEqual(readFileSync(result.path), bytes)
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET'])
  assert.equal(f.sessions.length, 2)
  assert.equal(f.logs.length, 1)
})

test('shutdown or a subsequently shared session prevents a pending retirement', async t => {
  for (const change of ['stop', 'shared']) {
    const f = fixture(t)
    const session = f.newSession()
    const sibling = f.stream(session)
    const err = f.reset(f.stream(session))
    if (change === 'stop') f.recovery.close()
    else session.originSet.push('https://coalesced.example.invalid')
    sibling.emit('close')
    assert.equal(session.closeCalls, 0)
    assert.equal(await f.recovery.waitForMetadataRetry(err, new AbortController().signal), false)
  }
})

test('two delayed drains that become idle together cannot rotate twice within the cooldown', t => {
  const f = fixture(t)
  const first = f.newSession()
  const holdFirst = f.stream(first)
  f.reset(f.stream(first))
  f.advance(31_000)
  const second = f.newSession()
  const holdSecond = f.stream(second)
  f.reset(f.stream(second))
  holdFirst.emit('close')
  holdSecond.emit('close')
  assert.equal(first.closeCalls, 1)
  assert.equal(second.closeCalls, 0)
  assert.equal(f.logs.length, 1)
})

test('an explicit default TLS port and DNS case name the same configured origin', t => {
  const f = fixture(t)
  const session = f.newSession()
  f.reset(f.stream(session, origin, 'DAEMON.EXAMPLE.INVALID:443'))
  assert.equal(session.closeCalls, 1)
})

test('a wedged sibling stream that never closes cannot pin a poisoned HTTP/2 session past forceDestroyMs', async t => {
  const f = fixture(t, { forceDestroyMs: 25 })
  const stuckSession = f.newSession()
  // Stream never emits close (simulates a stalled upload or unconsumed body).
  f.stream(stuckSession)
  f.reset(f.stream(stuckSession))
  assert.equal(stuckSession.closeCalls, 0)
  assert.equal(stuckSession.destroyCalls, 0)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(stuckSession.destroyCalls, 1)
  assert.equal(stuckSession.destroyed, true)
  assert.match(f.logs[0], /Destroying wedged HTTP\/2 session/)
  assert.equal((await loadMetadata(f)).projects.length, 1)
})
