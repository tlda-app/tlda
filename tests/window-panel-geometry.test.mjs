import assert from 'node:assert/strict'
import test from 'node:test'
import { Store, StoreSchema, createRecordType } from '@tldraw/store'
import { atom } from '@tldraw/state'
import { TLSyncClient, getTlsyncProtocolVersion } from '@tldraw/sync-core'
import { installWindowPanelGeometry } from '../src/shapes/window-panel-geometry.ts'

globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 1)
globalThis.cancelAnimationFrame = clearTimeout
async function waitFor(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('sync client did not emit the expected push')
}

const shapeType = createRecordType('shape', { scope: 'document', validator: { validate: value => value } })
const schema = StoreSchema.create({ shape: shapeType })
const original = { id: 'shape:chat', typeName: 'shape', type: 'fleet-chat', x: 10, y: 20,
  rotation: 0, props: { w: 400, h: 600, filter: [] } }
const storage = () => {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }
}
const isPanel = shape => shape.type === 'fleet-chat'
const makeStore = () => new Store({ schema, props: {} })
const remote = (store, shape) => store.mergeRemoteChanges(() => store.put([shape]))
const install = (store, saved = storage(), tabId = 'window-b', roomId = 'project') =>
  installWindowPanelGeometry(store, { storage: saved, roomId, tabId, isPanel })

test('a window keeps its chosen size and position while receiving other shape properties', () => {
  const store = makeStore()
  remote(store, original)
  const dispose = install(store)
  store.put([{ ...original, x: 30, props: { ...original.props, w: 500 } }])
  remote(store, { ...original, x: 100, props: { ...original.props, w: 800, filter: [[['to', 'someone']]] } })
  assert.equal(store.get(original.id).x, 30)
  assert.equal(store.get(original.id).props.w, 500)
  assert.deepEqual(store.get(original.id).props.filter, [[['to', 'someone']]])
  dispose()
})

test('a fresh window accepts the last shared layout; retained geometry restores only in its own room and tab', () => {
  const saved = storage()
  const a = makeStore()
  remote(a, original)
  const dispose = install(a, saved)
  a.put([{ ...original, props: { ...original.props, w: 510 } }])
  dispose()
  const last = { ...original, props: { ...original.props, w: 810 } }
  for (const [tab, room, expected] of [['window-b', 'project', 510], ['window-c', 'project', 810], ['window-b', 'other', 810]]) {
    const next = makeStore()
    remote(next, last)
    const stop = install(next, saved, tab, room)
    assert.equal(next.get(original.id).props.w, expected)
    stop()
  }
})

test('a window with no override accepts remote geometry, and deleting its own panel clears the override', () => {
  const store = makeStore()
  const stop = install(store)
  remote(store, original)
  remote(store, { ...original, x: 110 })
  assert.equal(store.get(original.id).x, 110)
  store.put([{ ...original, x: 220 }])
  store.remove([original.id])
  remote(store, original)
  assert.equal(store.get(original.id).x, original.x)
  stop()
})

test('actual sync rebase does not send retained geometry back with an unrelated edit', async t => {
  const store = makeStore()
  const sent = []
  let receive
  const socket = {
    connectionStatus: 'online', sendMessage: msg => sent.push(msg),
    onReceiveMessage: callback => { receive = callback; return () => {} },
    onStatusChange: () => () => {}, restart: () => assert.fail('unexpected reconnect'),
  }
  const client = new TLSyncClient({ store, socket, presence: atom('presence', null),
    onLoad() {}, onSyncError: reason => assert.fail(reason) })
  t.after(() => client.close())
  const connect = () => receive({ type: 'connect', connectRequestId: client.latestConnectRequestId,
    hydrationType: 'wipe_all', protocolVersion: getTlsyncProtocolVersion(), serverClock: 1,
    schema: schema.serialize(), diff: { [original.id]: ['put', original] }, isReadonly: false })
  connect()
  t.after(install(store))
  store.put([{ ...original, props: { ...original.props, w: 500 } }])
  store._flushHistory()
  client.sendUnsentChanges()
  const first = await waitFor(() => sent.find(msg => msg.type === 'push'))
  assert.ok(first)
  receive({ type: 'data', data: [{ type: 'push_result', clientClock: first.clientClock, action: 'commit', serverClock: 2 }] })
  client.rebase()
  receive({ type: 'data', data: [{ type: 'patch', serverClock: 3,
    diff: { [original.id]: ['patch', { props: ['patch', { w: ['put', 900] }] }] } }] })
  client.rebase()
  assert.equal(store.get(original.id).props.w, 500)
  const before = sent.length
  store.put([{ ...store.get(original.id), props: { ...store.get(original.id).props, filter: [[['to', 'someone']]] } }])
  store._flushHistory()
  client.sendUnsentChanges()
  const outgoing = await waitFor(() => sent.slice(before).find(msg => msg.type === 'push'))
  assert.ok(outgoing)
  assert.ok(!JSON.stringify(outgoing.diff).includes('"w"'), 'an unrelated edit must not overwrite remote geometry')
})
