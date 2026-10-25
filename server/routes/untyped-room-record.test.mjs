/**
 * A record with no typeName in a room makes the room unloadable: every client
 * refuses it with "Missing definition for record type undefined". chapter-bootstrap
 * held three such shapes, written through POST /:name/shapes, which required
 * only id and type. This drives the real projects router over a temp store and
 * posts the same body those shapes had.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, createProject, initProjectStore } from '../lib/project-store.mjs'
import { initSyncRooms, closeAllRooms, getRecord, replaceRoomSnapshot, upsertShape, UntypedRoomRecordError } from '../lib/sync-rooms.mjs'

const PROJECT = 'untyped-record-book'

test('the shape and snapshot routes refuse a record with no typeName and store a typed one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-untyped-record-'))
  const projectsDir = join(root, 'projects')
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(projectsDir)
    initSyncRooms(projectsDir, { evictIdleRooms: false })
    createProject({ name: PROJECT, title: 'Untyped record book', format: 'svg' })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const post = (path, body) => fetch(`${base}/api/projects/${PROJECT}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })

    // The body chapter-bootstrap's three shapes were written with.
    const untyped = { id: 'shape:ctrl-note-1', type: 'note', x: -500, y: -400, props: { w: 300, h: 200 } }
    const refused = await post('shapes', untyped)
    assert.equal(refused.status, 400)
    assert.match((await refused.json()).error, /shape:ctrl-note-1 .* has no typeName \(type "note"; a shape needs typeName "shape"\)/)
    assert.equal(await getRecord(`doc-${PROJECT}`, 'shape:ctrl-note-1'), null, 'nothing was stored')

    const typed = await post('shapes', { ...untyped, id: 'shape:typed-note-1', typeName: 'shape' })
    assert.equal(typed.status, 200)
    assert.equal((await getRecord(`doc-${PROJECT}`, 'shape:typed-note-1'))?.typeName, 'shape')

    const snapshot = await post('snapshot', { documents: [{ state: untyped, lastChangedClock: 1 }] })
    assert.equal(snapshot.status, 400)
    assert.equal((await getRecord(`doc-${PROJECT}`, 'shape:typed-note-1'))?.typeName, 'shape', 'the room was not replaced')

    // The writers behind the routes refuse it too, whoever calls them.
    assert.throws(() => replaceRoomSnapshot(`doc-${PROJECT}`, { documents: [{ state: { id: 'shape:a', type: 'geo' } }] }), UntypedRoomRecordError)
    await assert.rejects(upsertShape(`doc-${PROJECT}`, 'shape:a', () => ({ id: 'shape:a', type: 'geo' })), UntypedRoomRecordError)
    assert.equal(await getRecord(`doc-${PROJECT}`, 'shape:a'), null)
    // An empty id is no id: the record could never be addressed or deleted.
    await assert.rejects(upsertShape(`doc-${PROJECT}`, '', () => ({ id: '', typeName: 'shape', type: 'geo' })), /^UntypedRoomRecordError: refusing to write a record with no id to doc-untyped-record-book: it has no id$/)
    const noId = await post('snapshot', { documents: [{ state: { id: '', typeName: 'shape', type: 'geo' }, lastChangedClock: 1 }] })
    assert.equal(noId.status, 400)
  } finally {
    server.closeAllConnections?.()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

