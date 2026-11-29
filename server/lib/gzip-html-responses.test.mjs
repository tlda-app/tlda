import assert from 'node:assert/strict'
import { request } from 'node:http'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import express from 'express'
import { gzipHtmlResponses } from './gzip-html-responses.mjs'

const page = `<!doctype html><html><body>${'<section><h2>slide</h2><p>text</p></section>'.repeat(400)}</body></html>`

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    request({ port, path, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject).end()
  })
}

async function serve(t) {
  const app = express()
  app.use('/docs', gzipHtmlResponses)
  app.get('/docs/deck.html', (req, res) => res.type('html').send(page))
  app.get('/docs/tiny.html', (req, res) => res.type('html').send('<p>hi</p>'))
  app.get('/docs/page-info.json', (req, res) => res.json({ pages: page }))
  const server = app.listen(0)
  t.after(() => server.close())
  await new Promise(resolve => server.once('listening', resolve))
  return server.address().port
}

test('a /docs HTML page is sent gzipped to a client that accepts gzip, and decodes to the same page', async t => {
  const port = await serve(t)
  const res = await get(port, '/docs/deck.html', { 'Accept-Encoding': 'gzip, deflate, br' })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-encoding'], 'gzip')
  assert.match(res.headers['content-type'], /^text\/html/)
  assert.match(res.headers.vary, /Accept-Encoding/)
  assert.ok(res.body.length < page.length / 4, `${res.body.length} bytes sent for a ${page.length}-byte page`)
  assert.equal(gunzipSync(res.body).toString(), page)
})

test('a client that does not accept gzip, a tiny page and a JSON body go out as before', async t => {
  const port = await serve(t)
  const plain = await get(port, '/docs/deck.html')
  assert.equal(plain.headers['content-encoding'], undefined)
  assert.equal(plain.body.toString(), page)
  assert.match(plain.headers.vary, /Accept-Encoding/)
  const tiny = await get(port, '/docs/tiny.html', { 'Accept-Encoding': 'gzip' })
  assert.equal(tiny.headers['content-encoding'], undefined)
  assert.equal(tiny.body.toString(), '<p>hi</p>')
  const json = await get(port, '/docs/page-info.json', { 'Accept-Encoding': 'gzip' })
  assert.equal(json.headers['content-encoding'], undefined)
  assert.deepEqual(JSON.parse(json.body), { pages: page })
})

test('a repeat request with the gzipped ETag is answered 304', async t => {
  const port = await serve(t)
  const first = await get(port, '/docs/deck.html', { 'Accept-Encoding': 'gzip' })
  assert.ok(first.headers.etag)
  const again = await get(port, '/docs/deck.html', { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag })
  assert.equal(again.status, 304)
})
