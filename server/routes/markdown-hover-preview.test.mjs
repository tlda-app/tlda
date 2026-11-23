import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { unlink, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('existing file routes serve bounded rendered Markdown as inert JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'markdown-hover-route-'))
  process.env.TLDA_CONFIG_DIR = dir
  await writeFile(join(dir, 'server.yaml'), `uploadDir: ${join(dir, 'uploads')}\n`)
  const { createFleetRouter } = await import('./fleet.mjs')
  let reads = 0
  const app = express()
  app.use(createFleetRouter({
    requireOperationRead: (_req, _res, next) => next(),
    fleetStore: { getEventById: async () => ({ from: 'fleet:author' }), getAgent: async () => ({ id: 'fleet:author' }), getAgentDaemonRoute: async () => ({ daemon_key: 'owner' }) },
    sendDaemonEphemeral: async () => { reads++; return { text: '# Owned document' } },
  }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  let upload
  try {
    upload = await (await fetch(`${base}/api/upload`, { method: 'POST', headers: { 'x-filename': 'hover.md' }, body: '# Document\n<script>parent.bad = true</script>' })).json()
    const response = await fetch(`${base}${upload.url}&render=markdown`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.match((await response.json()).html, /<h1[^>]*>Document/)
    const original = await fetch(`${base}${upload.url}`)
    assert.match(await original.text(), /^# Document/)
    assert.equal((await fetch(`${base}/api/file?path=/etc/passwd&render=markdown`)).status, 404)
    assert.equal((await fetch(`${base}/api/file-preview?event=1&path=code.js&render=markdown`)).status, 400)
    assert.equal(reads, 0)
    const owned = await fetch(`${base}/api/file-preview?event=1&path=notes.md&render=markdown`)
    assert.match(owned.headers.get('content-type'), /^application\/json/)
    assert.match((await owned.json()).html, /Owned document/)
    assert.equal(reads, 1)
  } finally {
    if (upload?.path) await unlink(upload.path)
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true })
  }
})
