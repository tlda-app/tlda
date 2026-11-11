import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { answersPing, firstAnsweringViewer } from './viewer-capture-target.mjs'

// A socket that answers pings (a browser tab) or never does (a sleeping laptop
// whose socket the server has not yet reaped).
function socket(answers) {
  const ws = new EventEmitter()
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
  const asleep = socket(false)
  const awake = socket(true)
  const connections = { 'fleet:skip': [asleep], 'fleet:dan': [awake] }
  const ping = ws => answersPing(ws, 100)
  const chosen = await firstAnsweringViewer(['fleet:skip', 'fleet:dan'], id => connections[id] || [], { ping })
  assert.equal(chosen.humanId, 'fleet:dan')
  assert.equal(chosen.ws, awake)
  assert.deepEqual(chosen.silent, ['fleet:skip'])
})

test('no answering viewer means no viewer, at once rather than after the capture timeout', async () => {
  const connections = { 'fleet:skip': [socket(false)] }
  const ping = ws => answersPing(ws, 100)
  const started = Date.now()
  const chosen = await firstAnsweringViewer(['fleet:skip'], id => connections[id] || [], { ping })
  assert.equal(chosen.ws, null)
  assert.ok(Date.now() - started < 1000)
})
