import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import { appAssetCacheControl, precompressedAssets } from './app-assets.mjs'
import { precompressDist } from '../../scripts/precompress-dist.mjs'

// The same small chain unified-server mounts: the precompressed-asset middleware,
// then express.static with the cache rule, plus a stream under /assets that must
// stay a stream. The gzip copies are written by the real build script.
const BUNDLE = 'export const line = "the bundle is mostly repeated text";\n'.repeat(40000)

async function withApp(t, run) {
  const dist = mkdtempSync(join(tmpdir(), 'tlda-app-assets-'))
  mkdirSync(join(dist, 'assets'))
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>' + '<p>shell</p>'.repeat(400))
  writeFileSync(join(dist, 'assets/index-AbCd1234.js'), BUNDLE)
  writeFileSync(join(dist, 'assets/plain.js'), BUNDLE)
  writeFileSync(join(dist, 'assets/tiny-AbCd1234.js'), 'x')
  writeFileSync(join(dist, 'assets/picture-AbCd1234.png'), Buffer.alloc(20000, 7))
  const summary = await precompressDist(dist)
  const app = express()
  app.use(precompressedAssets(dist))
  app.get('/assets/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: first\n\n')
    req.on('close', () => res.end())
  })
  app.use(express.static(dist, { index: false, setHeaders: (res, file) => { const value = appAssetCacheControl(file); if (value) res.set('Cache-Control', value) } }))
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); rmSync(dist, { recursive: true, force: true }) })
  await run(`http://127.0.0.1:${server.address().port}`, dist, summary)
}

const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request(url, { method, headers }, res => {
    const chunks = []
    res.on('data', chunk => chunks.push(chunk))
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
  }).on('error', reject).end()
})

test('the build writes a gzip copy of each text asset, and only of those', async t => {
  await withApp(t, async (base, dist, summary) => {
    assert.equal(summary.files, 2, 'the two large text assets')
    assert.ok(summary.to < summary.from / 10)
    assert.ok(existsSync(join(dist, 'assets/index-AbCd1234.js.gz')))
    assert.equal(existsSync(join(dist, 'assets/tiny-AbCd1234.js.gz')), false, 'a tiny file is not worth it')
    assert.equal(existsSync(join(dist, 'assets/picture-AbCd1234.png.gz')), false, 'an image is already compressed')
    rmSync(join(dist, 'assets/plain.js'))
    await precompressDist(dist)
    assert.equal(existsSync(join(dist, 'assets/plain.js.gz')), false, 'a copy whose original is gone is removed')
  })
})

test('a hashed asset goes out gzipped from the build copy and is cached forever', async t => {
  await withApp(t, async base => {
    const gz = await get(`${base}/assets/index-AbCd1234.js`, { 'accept-encoding': 'gzip, br' })
    assert.equal(gz.status, 200)
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.match(gz.headers['content-type'], /javascript/)
    assert.ok(gz.body.length < BUNDLE.length / 10, `sent ${gz.body.length} of ${BUNDLE.length} bytes`)
    assert.equal(gunzipSync(gz.body).toString(), BUNDLE, 'the bytes survive')
    assert.match(gz.headers.vary, /Accept-Encoding/i)
    assert.equal(gz.headers['cache-control'], 'public, max-age=31536000, immutable')

    for (const headers of [{}, { 'accept-encoding': 'identity' }, { 'accept-encoding': 'gzip;q=0' }]) {
      const plain = await get(`${base}/assets/index-AbCd1234.js`, headers)
      assert.equal(plain.headers['content-encoding'], undefined, `no gzip for ${JSON.stringify(headers)}`)
      assert.equal(plain.body.toString(), BUNDLE)
    }
    const head = await get(`${base}/assets/index-AbCd1234.js`, { 'accept-encoding': 'gzip' }, 'HEAD')
    assert.equal(head.headers['content-encoding'], 'gzip')
    assert.equal(head.body.length, 0)
  })
})

test('a stale or missing copy falls back to the file as it is', async t => {
  await withApp(t, async (base, dist) => {
    const bundle = join(dist, 'assets/index-AbCd1234.js')
    const later = new Date(Date.now() + 60_000)
    utimesSync(bundle, later, later) // the original is newer than its copy
    const stale = await get(`${base}/assets/index-AbCd1234.js`, { 'accept-encoding': 'gzip' })
    assert.equal(stale.headers['content-encoding'], undefined)
    assert.equal(stale.body.toString(), BUNDLE)
    const missing = await get(`${base}/assets/tiny-AbCd1234.js`, { 'accept-encoding': 'gzip' })
    assert.equal(missing.headers['content-encoding'], undefined)
    assert.equal(missing.body.toString(), 'x')
  })
})

test('the shell and unhashed files are never cached as immutable, and nothing outside assets is reachable', async t => {
  await withApp(t, async base => {
    const index = await get(`${base}/index.html`, { 'accept-encoding': 'gzip' })
    assert.equal(index.headers['cache-control'], 'no-cache')
    assert.equal(index.headers['content-encoding'], undefined, 'the shell is injected per request and stays small')
    const plain = await get(`${base}/assets/plain.js`, { 'accept-encoding': 'gzip' })
    assert.doesNotMatch(String(plain.headers['cache-control'] || ''), /immutable/, 'a file with no hash in its name can change')
    for (const escape of ['/assets/..%2Findex.html', '/assets/%2e%2e/index.html', '/assets/..%2f..%2fetc%2fpasswd']) {
      const response = await get(`${base}${escape}`, { 'accept-encoding': 'gzip' })
      assert.notEqual(response.headers['content-encoding'], 'gzip', escape)
    }
  })
})

test('images and event streams are left alone', async t => {
  await withApp(t, async base => {
    const png = await get(`${base}/assets/picture-AbCd1234.png`, { 'accept-encoding': 'gzip' })
    assert.equal(png.headers['content-encoding'], undefined)
    assert.equal(png.body.length, 20000)
    // The stream's first event must arrive while the response is still open.
    const first = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/assets/events`, { headers: { 'accept-encoding': 'gzip, br' } }, res => {
        res.once('data', chunk => { req.destroy(); resolve({ encoding: res.headers['content-encoding'], chunk: chunk.toString() }) })
      })
      req.on('error', error => { if (error.code !== 'ECONNRESET') reject(error) })
      setTimeout(() => reject(new Error('the event stream did not deliver its first event')), 3000)
    })
    assert.equal(first.encoding, undefined)
    assert.equal(first.chunk, 'data: first\n\n')
  })
})
