import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import express from 'express'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPreviewCopyReceiver, isFlyPrivate, isLoopbackPeer, peerCheckFor, previewCopyReceiverConfig, startPreviewCopyReceiver } from './preview-copy.mjs'
import { previewManifest, sendPreviewCopy } from '../lib/publish-copy.mjs'

test('a peer is on the private network and nothing else is', () => {
  assert.equal(isFlyPrivate('fdaa:45:76e5:a7b:818:69c9:8d77:2'), true)
  assert.equal(isFlyPrivate('::ffff:fdaa:45::2'.replace('::ffff:', '::ffff:')), true)
  assert.equal(isFlyPrivate('127.0.0.1'), false)
  assert.equal(isFlyPrivate('::1'), false)
  assert.equal(isFlyPrivate('203.0.113.9'), false)
  assert.equal(isFlyPrivate(undefined), false)
})

test('a box says whether it receives copies, and an absent secret is not a default', () => {
  assert.equal(previewCopyReceiverConfig({}), null)
  const configured = previewCopyReceiverConfig({ TLDA_PREVIEW_COPY_RECEIVE: '1', TLDA_STATIC_DIR: '/srv/site' })
  assert.equal(configured.staticDir, '/srv/site')
  assert.equal(configured.secret, '', 'an unset secret stays empty so the route can refuse rather than assume')
  assert.equal(configured.host, '', 'an unset private address stays empty so starting can refuse rather than bind everything')
  assert.equal(configured.port, 5181)
})

test('with no private address to bind, the receiver refuses to start and says nothing is listening', async () => {
  await assert.rejects(
    () => startPreviewCopyReceiver({ staticDir: '/srv/site', secret: 'shhh', port: 5181, host: '' }),
    /FLY_PRIVATE_IP is unset.*Nothing is listening/s,
    'binding every interface would put the receiver on whatever the box publishes, so this must not fall back',
  )
})

test('a deployment that says nothing about copies starts no receiver', async () => {
  assert.equal(await startPreviewCopyReceiver(previewCopyReceiverConfig({})), null)
})

test('the peer check follows the binding, and loopback is loopback in every form', () => {
  assert.equal(isLoopbackPeer('127.0.0.1'), true)
  assert.equal(isLoopbackPeer('127.1.2.3'), true)
  assert.equal(isLoopbackPeer('::1'), true)
  assert.equal(isLoopbackPeer('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackPeer('fdaa:45::2'), false)
  assert.equal(isLoopbackPeer('203.0.113.9'), false)
  assert.equal(isLoopbackPeer(undefined), false)
  assert.equal(peerCheckFor('127.0.0.1'), isLoopbackPeer)
  assert.equal(peerCheckFor('::1'), isLoopbackPeer)
  assert.equal(peerCheckFor('fdaa:45:76e5:a7b:818:69c9:8d77:2'), isFlyPrivate,
    'a Fly-bound socket keeps the Fly check, exactly as it always did')
})

test('a box that is not on Fly names its own bind address, and Fly still works', () => {
  const named = previewCopyReceiverConfig({ TLDA_PREVIEW_COPY_RECEIVE: '1', TLDA_PREVIEW_COPY_HOST: '127.0.0.1', FLY_PRIVATE_IP: 'fdaa:45::2' })
  assert.equal(named.host, '127.0.0.1', 'the explicit host wins over the Fly address')
  const fly = previewCopyReceiverConfig({ TLDA_PREVIEW_COPY_RECEIVE: '1', FLY_PRIVATE_IP: 'fdaa:45::2' })
  assert.equal(fly.host, 'fdaa:45::2', 'a Fly box with no explicit host behaves as it always did')
  const neither = previewCopyReceiverConfig({ TLDA_PREVIEW_COPY_RECEIVE: '1' })
  assert.equal(neither.host, '', 'with neither set there is still nothing to bind')
})

test('a loopback-bound receiver takes a real copy from its own machine, secret still required', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-loopback-')), 'site')
  mkdirSync(staticDir, { recursive: true })
  const from = mkdtempSync(join(tmpdir(), 'preview-loopback-build-'))
  writeFileSync(join(from, 'page-info.json'), '[{"file":"book/a.html"}]')
  mkdirSync(join(from, 'book'), { recursive: true })
  writeFileSync(join(from, 'book', 'a.html'), 'same-box page')

  const server = await startPreviewCopyReceiver({ staticDir, secret: 'shhh', port: 0, host: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/preview-copy`
    const sent = await sendPreviewCopy({ from, url, secret: 'shhh' })
    assert.equal(sent.files, 2)
    assert.equal(readFileSync(join(staticDir, 'book', 'a.html'), 'utf8'), 'same-box page')
    const refused = await fetch(url, { method: 'POST', headers: { 'x-tlda-preview-copy': 'wrong' }, body: 'x', duplex: 'half' })
    assert.equal(refused.status, 401, 'the secret gate stands on loopback too')
  } finally { server.close() }
})

test('what is sent is only the changed files and its complete manifest', async () => {
  const from = mkdtempSync(join(tmpdir(), 'preview-send-'))
  mkdirSync(join(from, 'book'), { recursive: true })
  writeFileSync(join(from, 'book', 'index.html'), 'a page')
  const seen = []
  const result = await sendPreviewCopy({
    from,
    url: 'http://host.internal:5176/api/preview-copy',
    secret: 'shhh',
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      if (url.endsWith('/manifest')) return { ok: true, status: 200, text: async () => JSON.stringify({ version: 1, files: [], rootSha256: 'x' }) }
      return { ok: true, status: 200, text: async () => '{"ok":true}' }
    },
  })
  assert.equal(seen[0].url, 'http://host.internal:5176/api/preview-copy/manifest')
  assert.equal(seen[1].url, 'http://host.internal:5176/api/preview-copy')
  assert.equal(seen[1].init.headers['x-tlda-preview-copy'], 'shhh')
  assert.equal(seen[1].init.headers['x-tlda-preview-copy-root'], result.rootSha256)
  assert.equal(result.files, 1)
  assert.equal(seen[1].init.duplex, 'half')
})

test('a refusal from the host is reported with what it said', async () => {
  const from = mkdtempSync(join(tmpdir(), 'preview-send-'))
  writeFileSync(join(from, 'a'), 'x')
  await assert.rejects(
    () => sendPreviewCopy({
      from, url: 'http://host.internal:5176/api/preview-copy', secret: 'wrong',
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"error":"wrong or missing secret"}' }),
    }),
    /401.*wrong or missing secret/s,
  )
})

// A REAL SERVER, A REAL ARCHIVE, A REAL SWAP. Everything above this point tests
// a decision; these test the half that writes to disk, which otherwise would
// first run on the deployed box. `isPeer` is the only thing faked -- off Fly the
// caller is 127.0.0.1 and the network check would refuse before any of this.
async function receiverOn(staticDir, overrides = {}) {
  const app = express()
  app.use(createPreviewCopyReceiver({
    staticDir, secret: 'shhh', isPeer: () => true,
    log: { log() {}, warn() {} }, ...overrides,
  }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  return { url: `http://127.0.0.1:${server.address().port}/api/preview-copy`, close: () => server.close() }
}

function filePaths(root, current = '') {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = current ? `${current}/${entry.name}` : entry.name
    return entry.isDirectory() ? filePaths(join(root, entry.name), path) : [path]
  })
}

test('a copy sent from one box is what the other serves, and the one it replaces is gone', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-host-')), 'site')
  mkdirSync(staticDir, { recursive: true })
  writeFileSync(join(staticDir, 'stale.html'), 'the previous copy')
  const from = mkdtempSync(join(tmpdir(), 'preview-build-'))
  mkdirSync(join(from, 'book'), { recursive: true })
  writeFileSync(join(from, 'book', 'chapter-1.html'), 'the page Skip just edited')
  writeFileSync(join(from, 'unchanged.css'), 'same bytes')
  writeFileSync(join(from, 'page-info.json'), '[{"file":"book/chapter-1.html"}]')

  const host = await receiverOn(staticDir)
  try {
    const sent = await sendPreviewCopy({ from, url: host.url, secret: 'shhh' })
    assert.equal(sent.files, 3)
    assert.equal(readFileSync(join(staticDir, 'book', 'chapter-1.html'), 'utf8'), 'the page Skip just edited')
    assert.equal(readFileSync(join(staticDir, 'page-info.json'), 'utf8'), '[{"file":"book/chapter-1.html"}]')
    assert.deepEqual(filePaths(staticDir).sort(), ['book/chapter-1.html', 'page-info.json', 'unchanged.css'])
    assert.equal(existsSync(join(staticDir, '.tlda-preview-manifest.json')), false, 'the transport manifest must not be served')
    assert.throws(() => readFileSync(join(staticDir, 'stale.html')), /ENOENT/,
      'the previous copy must be replaced rather than merged into')

    writeFileSync(join(from, 'book', 'chapter-1.html'), 'the page Skip edited again')
    const differential = await sendPreviewCopy({ from, url: host.url, secret: 'shhh' })
    assert.equal(differential.files, 1, 'the second transfer contains only the changed blob')
    assert.equal(readFileSync(join(staticDir, 'unchanged.css'), 'utf8'), 'same bytes')
    assert.equal(readFileSync(join(staticDir, 'book', 'chapter-1.html'), 'utf8'), 'the page Skip edited again')
    assert.deepEqual(filePaths(staticDir).sort(), ['book/chapter-1.html', 'page-info.json', 'unchanged.css'])
    assert.equal(existsSync(join(staticDir, '.tlda-preview-manifest.json')), false, 'the transport manifest must not be served')
  } finally { host.close() }
})

test('a copy that would write outside the served directory is refused and writes nothing', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-host-')), 'site')
  mkdirSync(staticDir, { recursive: true })
  writeFileSync(join(staticDir, 'intact.html'), 'still here')
  const from = mkdtempSync(join(tmpdir(), 'preview-evil-'))
  writeFileSync(join(from, 'fine.html'), 'ok')
  // An archive naming a parent path. Built by tar itself so the test exercises
  // what tar would actually hand the unpacker, not a hand-written member name.
  const outside = mkdtempSync(join(tmpdir(), 'preview-outside-'))
  writeFileSync(join(outside, 'escaped.html'), 'should never land')
  const archive = join(mkdtempSync(join(tmpdir(), 'preview-evil-')), 'evil.tgz')
  await new Promise((resolve, reject) => {
    const child = spawn('tar', ['czf', archive, '-C', from, '.', '-C', outside, `../${outside.split('/').pop()}/escaped.html`])
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`tar exited ${code}`)))
  })

  const host = await receiverOn(staticDir)
  try {
    const response = await fetch(host.url, {
      method: 'POST',
      headers: { 'x-tlda-preview-copy': 'shhh' },
      body: readFileSync(archive),
      duplex: 'half',
    })
    assert.equal(response.status, 400)
    assert.equal(readFileSync(join(staticDir, 'intact.html'), 'utf8'), 'still here')
  } finally { host.close() }
})

test('a copy whose bytes changed on the wire is refused and writes nothing', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-host-')), 'site')
  mkdirSync(staticDir, { recursive: true })
  writeFileSync(join(staticDir, 'intact.html'), 'still here')
  const from = mkdtempSync(join(tmpdir(), 'preview-build-'))
  writeFileSync(join(from, 'page.html'), 'a page')

  const host = await receiverOn(staticDir)
  try {
    await assert.rejects(
      () => sendPreviewCopy({
        from, url: host.url, secret: 'shhh',
        fetchImpl: (url, init) => fetch(url, {
          ...init,
          headers: { ...init.headers, 'x-tlda-preview-copy-root': 'f'.repeat(64) },
        }),
      }),
      /400.*not ffffffffffff/s,
    )
    assert.equal(readFileSync(join(staticDir, 'intact.html'), 'utf8'), 'still here')
  } finally { host.close() }
})

test('a prepared manifest is reused and changed staging bytes are still refused', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-prepared-host-')), 'site')
  mkdirSync(staticDir, { recursive: true })
  writeFileSync(join(staticDir, 'intact.html'), 'still here')
  const from = mkdtempSync(join(tmpdir(), 'preview-prepared-build-'))
  writeFileSync(join(from, 'page.html'), 'prepared page')
  const manifest = await previewManifest(from)
  const host = await receiverOn(staticDir)
  try {
    // If the sender silently hashes again, this succeeds; the supplied
    // snapshot must instead reach the receiver and reject changed bytes.
    writeFileSync(join(from, 'page.html'), 'changed after preparation')
    await assert.rejects(
      sendPreviewCopy({ from, url: host.url, secret: 'shhh', manifest }),
      /assembled preview tree does not match manifest root/,
    )
    assert.equal(readFileSync(join(staticDir, 'intact.html'), 'utf8'), 'still here')
    writeFileSync(join(from, 'page.html'), 'prepared page')
    const sent = await sendPreviewCopy({ from, url: host.url, secret: 'shhh', manifest })
    assert.equal(sent.rootSha256, manifest.rootSha256)
    assert.deepEqual(await previewManifest(staticDir), manifest)
  } finally { host.close() }
})

test('an interrupted transfer leaves the previous complete tree serving', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-host-')), 'site')
  mkdirSync(staticDir, { recursive: true })
  writeFileSync(join(staticDir, 'intact.html'), 'still here')
  const host = await receiverOn(staticDir)
  try {
    const body = new Readable({ read() { this.push(Buffer.from('partial archive')); this.destroy(new Error('interrupted')) } })
    await assert.rejects(
      () => fetch(host.url, {
        method: 'POST',
        headers: { 'content-type': 'application/gzip', 'x-tlda-preview-copy': 'shhh' },
        body,
        duplex: 'half',
      }),
      /interrupted|fetch failed/s,
    )
    assert.equal(readFileSync(join(staticDir, 'intact.html'), 'utf8'), 'still here')
  } finally { host.close() }
})

test('taking a copy that changes one file clones the served tree instead of rewriting it', { skip: process.platform !== 'darwin' }, async () => {
  // Every received copy began by copying the whole served site into
  // `incoming`. On the iMac that is 2.8 GB per copy: 3.1 GB written by each
  // new server's first copy, and one more full copy after every build. Free
  // space cannot show it (the old tree is deleted at the swap), so this counts
  // the bytes this process writes; a clone is made by `cp -c` and writes none.
  const { execFileSync } = await import('node:child_process')
  const { randomBytes } = await import('node:crypto')
  const written = () => Number(execFileSync('python3', ['-c', [
    'import ctypes, sys',
    'lib = ctypes.CDLL("/usr/lib/libproc.dylib")',
    'class RI(ctypes.Structure): _fields_ = [("uuid", ctypes.c_uint8*16)] + [(n, ctypes.c_uint64) for n in "a b c d e f g h i j k l m n o p read written".split()]',
    'r = RI(); lib.proc_pid_rusage(int(sys.argv[1]), 2, ctypes.byref(r)); print(r.written)',
  ].join('\n'), String(process.pid)], { encoding: 'utf8' }).trim())
  const root = mkdtempSync(join(tmpdir(), 'preview-clone-'))
  const staticDir = join(root, 'site')
  const from = join(root, 'build')
  for (const dir of [staticDir, from]) mkdirSync(join(dir, 'book'), { recursive: true })
  const big = randomBytes(256 * 1024 * 1024)
  writeFileSync(join(from, 'book', 'big.bin'), big)
  writeFileSync(join(from, 'book', 'a.html'), 'first')
  const server = await startPreviewCopyReceiver({ staticDir, secret: 'shhh', port: 0, host: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/preview-copy`
    await sendPreviewCopy({ from, url, secret: 'shhh' })
    writeFileSync(join(from, 'book', 'a.html'), 'second')
    execFileSync('sync')
    const before = written()
    const sent = await sendPreviewCopy({ from, url, secret: 'shhh' })
    execFileSync('sync')
    const writtenMb = (written() - before) / 1048576
    assert.equal(sent.files, 1)
    assert.equal(readFileSync(join(staticDir, 'book', 'a.html'), 'utf8'), 'second')
    assert.ok(readFileSync(join(staticDir, 'book', 'big.bin')).equals(big))
    assert.ok(writtenMb < 64, `taking a one-file copy wrote ${Math.round(writtenMb)} MB`)
  } finally {
    server.close()
    execFileSync('rm', ['-rf', root])
  }
})
