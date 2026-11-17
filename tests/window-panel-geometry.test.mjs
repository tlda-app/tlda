import assert from 'node:assert/strict'
import test from 'node:test'
import { Store, StoreSchema, createRecordType } from '@tldraw/store'
import { atom } from '@tldraw/state'
import { TLSyncClient, getTlsyncProtocolVersion, applyObjectDiff } from '@tldraw/sync-core'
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
  installWindowPanelGeometry(store, { storage: saved, roomId, tabId, isPanel }).dispose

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

test('a panel first arriving remotely keeps its initial geometry, and local deletion clears it', () => {
  const store = makeStore()
  const stop = install(store)
  remote(store, original)
  remote(store, { ...original, x: 110 })
  assert.equal(store.get(original.id).x, original.x)
  store.put([{ ...original, x: 220 }])
  store.remove([original.id])
  remote(store, original)
  assert.equal(store.get(original.id).x, original.x)
  stop()
})

test('reconnect hydration preserves local geometry; a new layout explicitly replaces it', () => {
  const store = makeStore()
  remote(store, { ...original, props: { ...original.props, w: 520 } })
  const stop = install(store)
  store.mergeRemoteChanges(() => {
    store.remove([original.id])
    store.put([{ ...original, props: { ...original.props, w: 820 } }])
  })
  assert.equal(store.get(original.id).props.w, 520)
  store.remove([original.id])
  store.put([original])
  remote(store, { ...original, props: { ...original.props, w: 820 } })
  assert.equal(store.get(original.id).props.w, original.props.w)
  stop()
})

test('resizing and moving A leaves the loaded but untouched B panel in place', () => {
  const a = makeStore(), b = makeStore()
  remote(a, original)
  remote(b, original)
  const stopA = install(a, storage(), 'a')
  const stopB = install(b, storage(), 'b')
  a.put([{ ...original, x: 80, y: 90, props: { ...original.props, w: 800, h: 900, filter: [[['to', 'someone']]] } }])
  remote(b, a.get(original.id))
  const untouched = b.get(original.id)
  assert.deepEqual([untouched.x, untouched.y, untouched.props.w, untouched.props.h], [10, 20, 400, 600])
  assert.deepEqual(untouched.props.filter, [[['to', 'someone']]], 'non-geometry changes still arrive')
  stopA()
  stopB()
})

test('HUD position stays local while unrelated anchor metadata and other shapes still sync', () => {
  const store = makeStore()
  const anchor = { ...original, id: 'shape:anchor', type: 'geo',
    meta: { panOffset: 30, cameraY: 40, axis: 'x', rule: 'deck-above-1', unrelated: 'before' } }
  remote(store, anchor)
  const { dispose } = installWindowPanelGeometry(store, { storage: storage(), roomId: 'project', tabId: 'b',
    isPanel, isAnchor: shape => shape.id === anchor.id })
  remote(store, { ...anchor, meta: { ...anchor.meta, panOffset: 70, unrelated: 'after' } })
  assert.equal(store.get(anchor.id).meta.panOffset, 30)
  assert.equal(store.get(anchor.id).meta.unrelated, 'after')
  const other = { ...original, id: 'shape:document', type: 'html-page' }
  store.put([other])
  remote(store, { ...other, x: 99 })
  assert.equal(store.get(other.id).x, 99)
  dispose()
})

test('identity arriving after hydration restores only the now-owned panels', () => {
  const store = makeStore()
  const saved = storage()
  remote(store, original)
  const stop = install(store, saved)
  store.put([{ ...original, x: 42 }])
  stop()
  remote(store, { ...original, x: 84 })
  let ready = false
  const controls = installWindowPanelGeometry(store, { storage: saved, roomId: 'project', tabId: 'window-b',
    isPanel: shape => ready && isPanel(shape) })
  assert.equal(store.get(original.id).x, 84)
  ready = true
  controls.restore()
  assert.equal(store.get(original.id).x, 42)
  controls.dispose()
})

test('late identity keeps the loaded panel and anchor without any user adjustment', () => {
  const store = makeStore()
  const anchor = { ...original, id: 'shape:anchor', type: 'geo',
    meta: { panOffset: 30, cameraY: 40, axis: 'x', rule: 'deck-above-1' } }
  let ready = false
  const controls = installWindowPanelGeometry(store, { storage: storage(), roomId: 'project', tabId: 'b',
    isPanel: shape => ready && isPanel(shape), isAnchor: shape => ready && shape.id === anchor.id })
  remote(store, original)
  remote(store, anchor)
  remote(store, { ...original, x: 84 })
  ready = true
  controls.restore()
  remote(store, { ...original, x: 120 })
  remote(store, { ...anchor, meta: { ...anchor.meta, panOffset: 70 } })
  controls.restore()
  assert.equal(store.get(original.id).x, 84, 'seed after identity, not during unresolved hydration')
  assert.equal(store.get(anchor.id).meta.panOffset, 30)
  controls.dispose()
})

test('an anchor first arriving remotely after readiness is retained once', () => {
  const store = makeStore()
  const anchor = { ...original, id: 'shape:anchor', type: 'geo',
    meta: { panOffset: 30, cameraY: 40, axis: 'x', rule: 'deck-above-1' } }
  const controls = installWindowPanelGeometry(store, { storage: storage(), roomId: 'project', tabId: 'b',
    isPanel, isAnchor: shape => shape.id === anchor.id })
  remote(store, anchor)
  remote(store, { ...anchor, meta: { ...anchor.meta, panOffset: 70 } })
  assert.equal(store.get(anchor.id).meta.panOffset, 30)
  controls.dispose()
})

test('a content edit preserves the window’s initial layout', () => {
  const store = makeStore()
  remote(store, original)
  const stop = install(store)
  store.put([{ ...original, props: { ...original.props, filter: [[['to', 'someone']]] } }])
  remote(store, { ...store.get(original.id), x: 90 })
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

test('a new window inherits the latest shared value of each field, not one window’s complete layout', async t => {
  const store = makeStore()
  const sent = []
  let receive
  const client = new TLSyncClient({ store, presence: atom('presence', null),
    onLoad() {}, onSyncError: reason => assert.fail(reason), socket: {
      connectionStatus: 'online', sendMessage: message => sent.push(message),
      onReceiveMessage: callback => { receive = callback; return () => {} },
      onStatusChange: () => () => {}, restart: () => assert.fail('unexpected reconnect'),
    } })
  t.after(() => client.close())
  const margin = { ...original, id: 'shape:margin', x: 800 }
  receive({ type: 'connect', connectRequestId: client.latestConnectRequestId,
    hydrationType: 'wipe_all', protocolVersion: getTlsyncProtocolVersion(), serverClock: 1,
    schema: schema.serialize(), diff: { [original.id]: ['put', original], [margin.id]: ['put', margin] }, isReadonly: false })
  t.after(install(store, storage(), 'window-a'))

  // A chooses width 500. B then moves/resizes chat and positions margin.
  store.put([{ ...original, props: { ...original.props, w: 500 } }])
  store._flushHistory()
  client.sendUnsentChanges()
  const first = await waitFor(() => sent.find(message => message.type === 'push'))
  receive({ type: 'data', data: [{ type: 'push_result', clientClock: first.clientClock, action: 'commit', serverClock: 2 }] })
  client.rebase()
  const sharedChat = { ...original, x: 90, props: { ...original.props, w: 900 } }
  const sharedMargin = { ...margin, x: 1000 }
  receive({ type: 'data', data: [{ type: 'patch', serverClock: 3,
    diff: { [original.id]: ['put', sharedChat], [margin.id]: ['put', sharedMargin] } }] })
  client.rebase()
  assert.equal(store.get(original.id).x, 10, 'B does not move A’s locally chosen chat layout')

  // A changes only chat width. Shared fields retain their ordinary sync
  // semantics: no complete-panel or whole-window snapshot is sent.
  const from = sent.length
  const localChat = store.get(original.id)
  store.put([{ ...localChat, props: { ...localChat.props, w: 600 } }])
  store._flushHistory()
  client.sendUnsentChanges()
  const outgoing = await waitFor(() => sent.slice(from).find(message => message.type === 'push'))
  assert.deepEqual(outgoing.diff, { [original.id]: ['patch', { props: ['patch', { w: ['put', 600] }] }] })
  const latestChat = applyObjectDiff(sharedChat, outgoing.diff[original.id][1])
  const fresh = makeStore()
  remote(fresh, latestChat)
  remote(fresh, sharedMargin)
  t.after(install(fresh, storage(), 'window-c'))
  assert.deepEqual([store.get(original.id).x, store.get(original.id).props.w], [10, 600])
  assert.deepEqual([fresh.get(original.id).x, fresh.get(original.id).props.w], [90, 600])
  assert.equal(fresh.get(margin.id).x, 1000, 'A’s chat edit leaves B’s last margin position alone')
})
