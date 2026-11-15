import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { artifactContentEtag, sendArtifactFile } from './artifact-response.mjs'
import { retainArtifact } from './build-artifacts.mjs'

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-response-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function get(port, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/figure.svg', headers, method }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

test('identical retained builds with different mtimes revalidate with 304; changed bytes return 200', async t => {
  const dir = await temporary(t)
  const input = join(dir, 'input')
  await mkdir(input)
  const bytes = '<svg xmlns="http://www.w3.org/2000/svg"><text>first</text></svg>'
  await writeFile(join(input, 'figure.svg'), bytes)
  const options = { project: 'lesson', root: 'deck.qmd', fromDir: input, storeRoot: join(dir, 'store'), sourceRevision: 'one' }
  const first = await retainArtifact({ ...options, buildId: 'first' })
  let served = join(first.dir, 'output', 'figure.svg')
  // Different whole-second dates exercise browsers sending both validators.
  await utimes(served, new Date('2026-01-01'), new Date('2026-01-01'))
  const app = express()
  app.get('/figure.svg', async (_req, res) => {
    res.set('Cache-Control', 'no-cache')
    return sendArtifactFile(res, served, { dotfiles: 'allow' })
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const port = server.address().port
  const initial = await get(port)
  assert.equal(initial.status, 200)
  assert.equal(initial.body, bytes)
  assert.equal(initial.headers['cache-control'], 'no-cache')
  assert.ok(initial.headers.etag)

  const second = await retainArtifact({ ...options, sourceRevision: 'two', buildId: 'second' })
  const oldFile = served
  served = join(second.dir, 'output', 'figure.svg')
  assert.notEqual((await stat(served)).mtimeMs, (await stat(oldFile)).mtimeMs)
  assert.deepEqual(await readFile(served), await readFile(oldFile))
  const same = await get(port, { 'If-None-Match': initial.headers.etag, 'If-Modified-Since': initial.headers['last-modified'] })
  assert.equal(same.status, 304)
  assert.equal(same.body, '')
  assert.equal(same.headers.etag, initial.headers.etag)
  assert.equal(same.headers['cache-control'], 'no-cache')

  await writeFile(join(input, 'figure.svg'), bytes.replace('first', 'other'))
  const third = await retainArtifact({ ...options, sourceRevision: 'three', buildId: 'third' })
  served = join(third.dir, 'output', 'figure.svg')
  const changed = await get(port, { 'If-None-Match': initial.headers.etag })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers.etag, initial.headers.etag)
  assert.equal(changed.body, bytes.replace('first', 'other'))
  const head = await get(port, {}, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
  assert.equal(head.headers.etag, changed.headers.etag)
  const range = await get(port, { Range: 'bytes=0-3' })
  assert.equal(range.status, 206)
  assert.equal(range.body, '<svg')
})

test('memo shares concurrent hashes, notices same-size rewrites with preserved mtime, and has a bound', async t => {
  const dir = await temporary(t)
  const file = join(dir, 'memo.svg')
  await writeFile(file, 'first')
  await utimes(file, new Date('2026-01-01'), new Date('2026-01-01'))
  const before = await stat(file)
  const readStream = fs.createReadStream
  let reads = 0
  t.mock.method(fs, 'createReadStream', (...args) => { reads++; return readStream(...args) })
  const tags = await Promise.all(Array.from({ length: 8 }, () => artifactContentEtag(file)))
  assert.equal(new Set(tags).size, 1)
  assert.equal(reads, 1)
  await writeFile(file, 'other')
  await utimes(file, before.atime, before.mtime)
  assert.notEqual(await artifactContentEtag(file), tags[0])
  assert.equal(reads, 2)
  for (let i = 0; i < 4096; i++) {
    const next = join(dir, `${i}.svg`)
    await writeFile(next, 'data')
    await artifactContentEtag(next)
    if (i === 512) {
      const count = reads
      await artifactContentEtag(join(dir, '0.svg'))
      assert.equal(reads, count, 'several hundred active assets remain warm')
    }
  }
  const count = reads
  await artifactContentEtag(file)
  assert.equal(reads, count + 1, 'old memo entry is evicted')
})

test('a failed hash is not retained as a permanently rejected memo entry', async t => {
  const dir = await temporary(t)
  const file = join(dir, 'retry.svg')
  await writeFile(file, 'bytes')
  const spy = t.mock.method(fs, 'createReadStream', () => { throw new Error('read failed') })
  await assert.rejects(artifactContentEtag(file), /read failed/)
  spy.mock.restore()
  assert.match(await artifactContentEtag(file), /^W\/"sha256-/)
})

test('missing files, directories, and non-directory path components keep sendFile responses', async t => {
  const dir = await temporary(t)
  const regular = join(dir, 'regular')
  await writeFile(regular, 'file')
  let served = join(dir, 'missing.svg')
  const app = express()
  app.get('/figure.svg', async (_req, res) => {
    res.set('Cache-Control', 'no-cache')
    return sendArtifactFile(res, served)
  })
  app.use((error, _req, res, _next) => res.status(error.status || 500).end())
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  for (const path of [join(dir, 'missing.svg'), dir, join(regular, 'child.svg')]) {
    served = path
    const response = await get(server.address().port)
    assert.equal(response.status, 404, path)
    assert.equal(response.headers.etag, undefined, 'no validator for an unreadable artifact')
  }
})
