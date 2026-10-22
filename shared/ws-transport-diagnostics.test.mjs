import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocket, WebSocketServer } from 'ws'
import { sendWithTransportDiagnostics } from './ws-transport-diagnostics.mjs'

test('an untagged send preserves its argument list, callback and return', () => {
  const callback = () => {}
  const token = Symbol('return')
  const calls = []
  const ws = { send(...args) { assert.equal(this, ws); calls.push(args); return token } }
  assert.equal(sendWithTransportDiagnostics(ws, 'private', null), token)
  assert.equal(sendWithTransportDiagnostics(ws, 'private', null, callback), token)
  assert.deepEqual(calls, [['private'], ['private', callback]])
  assert.equal(Object.getOwnPropertySymbols(ws).length, 0)
})

test('tagged wrappers preserve original this, arguments, returns and callback errors', () => {
  const events = []
  const token = Symbol('dispatch return')
  const error = Object.assign(new Error('private error detail'), { code: 'EPIPE' })
  const callbackThis = {}
  let received
  const sender = {
    _state: 0, _queue: [], _bufferedBytes: 0,
    dispatch(...args) { assert.equal(this, sender); received = args; return this.sendFrame(['private'], args[3]) },
    sendFrame(...args) { assert.equal(this, sender); assert.deepEqual(args[0], ['private']); args[1].call(callbackThis, error, 7); return token },
  }
  const opts = { fin: true }
  const ws = { _sender: sender, _socket: { writableLength: 3 }, _extensions: {}, send(data, callback) { return sender.dispatch(data, true, opts, callback) } }
  let callbackArgs
  const result = sendWithTransportDiagnostics(ws, 'private', event => events.push(event), function (...args) {
    assert.equal(this, callbackThis); callbackArgs = args
  })
  assert.equal(result, token)
  assert.equal(received[0], 'private')
  assert.equal(received[1], true)
  assert.equal(received[2], opts)
  assert.deepEqual(callbackArgs, [error, 7])
  assert.deepEqual(events.map(e => e.phase), ['sendCall', 'senderDispatch', 'socketWriteStart', 'socketWriteComplete'])
  assert.equal(events.at(-1).errorCode, 'EPIPE')
  assert.ok(!JSON.stringify(events).includes('private'))
})

test('original throws propagate and an observation failure does not block a send', () => {
  const error = new Error('original throw')
  const sender = { dispatch() { throw error }, sendFrame() {} }
  const ws = { _sender: sender, send(data, callback) { return sender.dispatch(data, true, {}, callback) } }
  assert.throws(() => sendWithTransportDiagnostics(ws, 'private', () => {}), value => value === error)
  const originalError = console.error
  console.error = () => {}
  try {
    const normal = { send() { return 17 } }
    assert.equal(sendWithTransportDiagnostics(normal, 'private', () => { throw new Error('observer') }), 17)
  } finally { console.error = originalError }
})

test('the real compressed WebSocket path reports writes without changing the frame', async t => {
  const server = new WebSocketServer({ port: 0, perMessageDeflate: true })
  await once(server, 'listening')
  const connected = once(server, 'connection')
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
  const [peer] = await connected
  t.after(() => { client.terminate(); peer.terminate(); server.close() })
  await once(client, 'open')
  const events = []
  const received = once(peer, 'message')
  const payload = 'ordinary transport control'.repeat(200)
  await new Promise((resolve, reject) => sendWithTransportDiagnostics(client, payload, event => events.push(event), error => error ? reject(error) : resolve()))
  assert.equal((await received)[0].toString(), payload)
  assert.equal(events.find(e => e.phase === 'senderDispatch').compress, true)
  assert.equal(events[0].compressionNegotiated, true)
  assert.deepEqual(events.map(e => e.phase), ['sendCall', 'senderDispatch', 'socketWriteStart', 'socketWriteComplete'])
  const untagged = once(peer, 'message')
  client.send('untagged control')
  assert.equal((await untagged)[0].toString(), 'untagged control')
  assert.equal(events.length, 4)
})
