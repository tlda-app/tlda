import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('optional record versions retain the raw original and expose only its ordered amendments', async () => {
  const config = mkdtempSync(join(tmpdir(), 'tlda-event-versions-'))
  writeFileSync(join(config, 'server.yaml'), '{}')
  process.env.TLDA_CONFIG_DIR = config
  const { createFleetRouter } = await import('./fleet.mjs')
  const { FleetStore } = await import('../lib/fleet-store.mjs')
  const store = new FleetStore(':memory:', { taskDoc: false })
  const add = (id, type, text, metadata = {}) => store.db.prepare(
    'INSERT INTO events(id,type,timestamp,text,metadata) VALUES(?,?,?,?,?)',
  ).run(id, type, '2026-11-01T01:02:03Z', text, JSON.stringify(metadata))
  add(1, 'chat', 'V1'); add(2, 'amend', 'V2', { amends: 1 }); add(3, 'amend', 'V3', { amends: 1 })
  add(4, 'chat', 'unamended'); add(5, 'amend', 'unrelated', { amends: 4 })
  const app = express()
  app.use(createFleetRouter({ fleetStore: store, requireOperationRead: (_req, _res, next) => next() }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const get = async path => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`)
    assert.equal(response.status, 200)
    return response.json()
  }
  try {
    for (const path of ['/api/events/chat/1', '/api/events/by-id/1', '/api/search-results/msg/1']) {
      const raw = await get(path), versions = await get(path + '?versions=1')
      const key = path.includes('search-results') ? 'result' : 'event'
      assert.equal(raw[key].text, 'V1')
      assert.equal(raw.amendments, undefined)
      assert.deepEqual(versions[key], raw[key])
      assert.deepEqual(versions.amendments.map(e => [e.id, e.text]), [[2, 'V2'], [3, 'V3']])
    }
    for (const path of ['/api/events/amend/2', '/api/events/by-id/2', '/api/search-results/msg/2']) {
      assert.deepEqual(await get(path + '?versions=1'), await get(path))
    }
    add(6, 'chat', 'never amended')
    assert.deepEqual((await get('/api/events/chat/6?versions=1')).amendments, [])
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/events/chat/2?versions=1`)).status, 404)
  } finally {
    await new Promise(resolve => server.close(resolve))
    store.close()
    rmSync(config, { recursive: true, force: true })
  }
})
