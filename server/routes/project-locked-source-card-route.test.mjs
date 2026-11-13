import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore } from '../lib/project-store.mjs'
import { closeAllRooms, deleteShape, getOrCreateRoom, getRecord, initSyncRooms, LockedSourceCardError, putShape, updateShape } from '../lib/sync-rooms.mjs'

const PROJECT = 'locked-card-deck'
const ROOM = `doc-${PROJECT}`
const CARD_ID = 'shape:card-locked-1'

function lockedCard(overrides = {}) {
  return {
    id: CARD_ID,
    type: 'inline-doc',
    typeName: 'shape',
    x: 120,
    y: 340,
    rotation: 0,
    index: 'a1',
    parentId: 'page:page',
    isLocked: false,
    opacity: 1,
    props: {
      w: 520,
      h: 420,
      url: '/docs/demo/deck.html',
      title: 'Slide 2: Sampling frame',
      line: 45,
      file: 'deck.qmd',
      collapsed: false,
      locked: true,
    },
    meta: { sourceAnchor: { file: 'chapter-source.qmd', line: 112, shapeId: 'shape:source-page' } },
    ...overrides,
  }
}

async function withApp(run) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-locked-card-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    initSyncRooms(join(root, 'projects'), { evictIdleRooms: false })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    assert.equal((await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: PROJECT, mainFile: 'deck.qmd', format: 'qmd' }),
    })).status, 201)
    await putShape(ROOM, lockedCard())
    await run(base)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('POST /:name/shapes cannot upsert over a locked inline-doc', async () => {
  await withApp(async base => {
    const shapes = `${base}/${PROJECT}/shapes`
    const card = lockedCard()
    for (const attempt of [
      { ...card, props: { ...card.props, locked: false } },
      { ...card, props: { ...card.props, url: '/docs/other/deck.html' } },
      { ...card, type: 'geo', props: { w: 10, h: 10 } },
      { ...card, meta: { sourceAnchor: { ...card.meta.sourceAnchor, line: 200 } } },
    ]) {
      const res = await fetch(shapes, json('POST', attempt))
      assert.equal(res.status, 409)
      assert.match((await res.json()).error, /Refusing to overwrite locked source card shape:card-locked-1/)
    }
    assert.deepEqual(await getRecord(ROOM, CARD_ID), card, 'the locked card is untouched')

    // Counterfactual: a POST over the same card that keeps its lock and target
    // (a move) is an ordinary upsert.
    const moved = await fetch(shapes, json('POST', { ...card, x: 500 }))
    assert.equal(moved.status, 200)
    assert.equal((await getRecord(ROOM, CARD_ID)).x, 500)
  })
})

test('PUT /:name/shapes/:id refuses a type change, retarget or unlock on a locked inline-doc', async () => {
  await withApp(async base => {
    const url = `${base}/${PROJECT}/shapes/${encodeURIComponent(CARD_ID)}`
    for (const updates of [
      { type: 'geo' },
      { props: { locked: false } },
      { props: { url: '/docs/other/deck.html' } },
    ]) {
      const res = await fetch(url, json('PUT', updates))
      assert.equal(res.status, 409, JSON.stringify(updates))
      assert.match((await res.json()).error, /Refusing to retarget locked source card/)
    }
    assert.deepEqual(await getRecord(ROOM, CARD_ID), lockedCard())

    // Counterfactual: moving and folding a locked card is allowed.
    const res = await fetch(url, json('PUT', { x: 200, props: { collapsed: true } }))
    assert.equal(res.status, 200)
    const after = await getRecord(ROOM, CARD_ID)
    assert.equal(after.x, 200)
    assert.equal(after.props.collapsed, true)
    assert.equal(after.props.locked, true)
  })
})

test('DELETE /:name/shapes/:id refuses a locked inline-doc inside the delete transaction', async () => {
  await withApp(async base => {
    const url = `${base}/${PROJECT}/shapes/${encodeURIComponent(CARD_ID)}`
    const res = await fetch(url, { method: 'DELETE' })
    assert.equal(res.status, 409)
    assert.match((await res.json()).error, /Refusing to delete locked source card/)
    assert.ok(await getRecord(ROOM, CARD_ID))
  })
})

test('the sync-room writers themselves refuse to unlock, retarget or delete a locked card', async () => {
  await withApp(async () => {
    // Directly at the storage boundary, with no route check in front: an
    // updater that unlocks, retargets or retypes the card is refused.
    for (const change of [
      current => ({ ...current, props: { ...current.props, locked: false } }),
      current => ({ ...current, props: { ...current.props, url: '/docs/other/deck.html' } }),
      current => ({ ...current, type: 'geo' }),
    ]) {
      await assert.rejects(updateShape(ROOM, CARD_ID, change), LockedSourceCardError)
    }
    await assert.rejects(deleteShape(ROOM, CARD_ID), LockedSourceCardError)
    assert.deepEqual(await getRecord(ROOM, CARD_ID), lockedCard())

    // Counterfactual: a move through updateShape is written.
    await updateShape(ROOM, CARD_ID, current => ({ ...current, x: 777 }))
    assert.equal((await getRecord(ROOM, CARD_ID)).x, 777)
  })
})

test('the reader\'s lock toggle still unlocks, after which the card can be retargeted and deleted', async () => {
  await withApp(async base => {
    // The canvas toggle is editor.updateShape({ props: { locked } }); the sync
    // socket applies that push straight into room storage, not through the
    // server's REST shape writers that carry the lock check.
    const room = await getOrCreateRoom(ROOM)
    room.storage.transaction(txn => {
      const current = txn.get(CARD_ID)
      txn.set(CARD_ID, { ...current, props: { ...current.props, locked: false } })
    })
    assert.equal((await getRecord(ROOM, CARD_ID)).props.locked, false)

    const url = `${base}/${PROJECT}/shapes/${encodeURIComponent(CARD_ID)}`
    assert.equal((await fetch(url, json('PUT', { props: { url: '/docs/other/deck.html' } }))).status, 200)
    assert.equal((await getRecord(ROOM, CARD_ID)).props.url, '/docs/other/deck.html')
    assert.equal((await fetch(url, { method: 'DELETE' })).status, 200)
    assert.equal(await getRecord(ROOM, CARD_ID), null)
  })
})
