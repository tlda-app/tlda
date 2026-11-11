import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { answersPing, describeSilent, firstAnsweringViewer, mostRecentConnection } from './viewer-capture-target.mjs'

// A socket that answers pings (a browser tab) or never does (a sleeping laptop
// whose socket the server has not yet reaped).
function socket(answers, fields = {}) {
  const ws = Object.assign(new EventEmitter(), fields)
  ws.ping = () => { if (answers) setImmediate(() => ws.emit('pong')) }
  return ws
}

test('a socket that answers a ping is live, and one that stays silent is not', async () => {
  assert.equal(await answersPing(socket(true), 200), true)
  const started = Date.now()
  assert.equal(await answersPing(socket(false), 200), false)
  assert.ok(Date.now() - started < 1000)
})

test('the capture skips a viewer whose machine is asleep and takes the next one that answers', async () => {
  const asleep = socket(false, { _wsSessionId: 's1', _wsLastPongAt: 1_000 })
  const awake = socket(true)
  const connections = { 'fleet:skip': [asleep], 'fleet:dan': [awake] }
  const ping = ws => answersPing(ws, 100)
  const chosen = await firstAnsweringViewer(['fleet:skip', 'fleet:dan'], id => connections[id] || [], { ping, now: () => 48_000 })
  assert.equal(chosen.humanId, 'fleet:dan')
  assert.equal(chosen.ws, awake)
  assert.deepEqual(chosen.silent, [{ humanId: 'fleet:skip', session: 's1', lastPongAgoMs: 47_000 }])
  assert.equal(describeSilent(chosen.silent, id => id.slice(6)), 'skip (browser session s1, last pong 47 s ago)')
})

test('no answering viewer means no viewer, at once rather than after the capture timeout', async () => {
  const connections = { 'fleet:skip': [socket(false)] }
  const ping = ws => answersPing(ws, 100)
  const started = Date.now()
  const chosen = await firstAnsweringViewer(['fleet:skip'], id => connections[id] || [], { ping })
  assert.equal(chosen.ws, null)
  assert.equal(chosen.candidates, 1)
  assert.ok(Date.now() - started < 1000)
})

// Review of viewer-capture-live: one after another, six silent sockets ahead
// of a live one cost 18 s, past the reader's 15 s margin over the capture wait.
test('silent sockets are pinged together, so they cost one ping wait, not one each', async () => {
  const awake = socket(true)
  const connections = { 'fleet:skip': [...Array.from({ length: 6 }, () => socket(false)), awake] }
  const ping = ws => answersPing(ws, 200)
  const started = Date.now()
  const chosen = await firstAnsweringViewer(['fleet:skip'], id => connections[id] || [], { ping })
  assert.equal(chosen.ws, awake)
  assert.equal(chosen.silent.length, 6)
  assert.ok(Date.now() - started < 400, `${Date.now() - started} ms`)
})

test('the most recent connection is the one opened last', () => {
  const older = socket(false, { _wsConnectedAt: 1 })
  const newer = socket(false, { _wsConnectedAt: 2 })
  assert.equal(mostRecentConnection([older, newer]), newer)
  assert.equal(mostRecentConnection([]), null)
})
