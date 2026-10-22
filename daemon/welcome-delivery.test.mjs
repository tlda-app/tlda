import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { DaemonOutbox } from './outbox.mjs'
import { DaemonDeliveryRuntime } from './delivery-runtime.mjs'
import { DAEMON_OUTBOX_ACK_TYPE, DAEMON_OUTBOX_ERROR_TYPE } from '../shared/daemon-delivery.mjs'

// Execute the actual entrypoint handlers without starting the daemon. Holding
// their real awaits exposes the delivery interleaving, not just source order.
const source = readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('fleet-daemon.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
function declaration(name) {
  const node = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)
  assert.ok(node, `production function ${name} exists`)
  return node
}
let closeHandler
function findClose(node) {
  if (ts.isPropertyAssignment(node) && node.name.getText(ast) === 'onClose') closeHandler = node.initializer
  ts.forEachChild(node, findClose)
}
findClose(declaration('connect'))
assert.ok(closeHandler, 'production connection close handler exists')

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function harness(t) {
  let now = Date.parse('2026-10-22T00:00:00Z')
  let connected = true
  const sent = []
  const outbox = new DaemonOutbox(':memory:', { clock: () => new Date(now).toISOString() })
  const context = vm.createContext({
    _serverReady: false, daemonWsConnectedAtMs: now, process: { pid: 123 },
    DAEMON_OUTBOX_ACK_TYPE, DAEMON_OUTBOX_ERROR_TYPE,
    machineRpc: { handleReply: () => false },
    traceGate1() {}, MACHINE_ID: 'test', ACTIVE_ENV: 'testing', BOOT_ID: 'boot', SERVER: 'test',
    serverProjects: [], projects: [], loadLocallyBoundProjects: async () => [],
    applyProjectWorldOwnership() {}, sourceSync: { headChanged: async () => {} },
    applyDaemonGrants() {}, permissionLedger: {}, daemonSpawnConfig: {},
    log: { info() {} }, sendActivityDeliveryMetrics() {},
    reconcileJsonlProcessBindings: async () => {},
    agentLiveness: { declareAll() {}, checkAll: async () => {} },
    jsonlIngestor: { resumeAfterServerReady() {}, startMuseHistoricalBackfill() {}, retryPendingNativeSubagents() {} },
    gooseSupervisor: { startActivityPolling() {} }, agySupervisor: { startActivityPolling() {} },
    promptPlan: { startAutoAcceptSweep() {} },
    ACTIVITY_DELIVERY_STAGES: { DAEMON_WS_DISCONNECTED: 'disconnected' },
    daemonActivityDeliveryCounters: { record() {} }, alivenessCache: new Map(), teardownWatchers() {},
  })
  const delivery = new DaemonDeliveryRuntime({
    outbox, send: message => { sent.push(message.__daemon_outbox_id); return true },
    isConnected: () => connected, isReady: () => context._serverReady,
    inflightDeadlineMs: 120000, flushByteBudget: 1048576, now: () => now,
  })
  context.daemonDelivery = delivery
  const message = vm.runInContext(`(${declaration('handleServerMessage').getText(ast)})`, context)
  const close = vm.runInContext(`(${closeHandler.getText(ast)})`, context)
  t.after(() => { delivery.dispose(); outbox.close() })
  return {
    context, outbox, delivery, sent, message, close,
    welcome: () => message({ type: 'daemon-welcome', projects: [{ name: 'project', revision: 'revision' }] }, 'attempt'),
    enqueue: id => delivery.send({ type: 'activity-event', __daemon_outbox_id: id, ts: new Date(now).toISOString() }),
    advance: ms => { now += ms }, setConnected: value => { connected = value },
  }
}

test('welcome awaits cannot clear offers already made on that connection', async t => {
  const h = harness(t)
  const metadata = deferred(), head = deferred(), headStarted = deferred()
  h.context.loadLocallyBoundProjects = () => metadata.promise
  h.context.sourceSync.headChanged = () => { headStarted.resolve(); return head.promise }
  h.enqueue('natural-activity')
  const welcoming = h.welcome()
  assert.equal(h.context._serverReady, true, 'delivery stays available during metadata loading')
  h.delivery.flushDurable()
  assert.deepEqual(h.sent, ['natural-activity'])
  metadata.resolve([])
  await headStarted.promise
  h.delivery.flushDurable()
  assert.deepEqual(h.sent, ['natural-activity'], 'the head await does not offer a duplicate')
  head.resolve()
  await welcoming
  h.delivery.flushDurable()
  assert.deepEqual(h.sent, ['natural-activity'], 'finishing welcome must preserve current-connection inflight')
  assert.equal(h.outbox.get('natural-activity').attempts, 1)
  await h.message({ type: DAEMON_OUTBOX_ACK_TYPE, outbox_id: 'natural-activity' }, 'attempt')
  assert.equal(h.outbox.get('natural-activity'), null, 'the normal handler ACK still retires the row')
})

test('actual reconnect reoffers old debt once and keeps normal deadline and ACK behavior', async t => {
  const h = harness(t)
  await h.welcome()
  h.enqueue('unacked-before-disconnect')
  h.delivery.flushDurable()
  h.close('connect-timeout', 'failed-attempt', { established: false })
  assert.equal(h.context._serverReady, true, 'a failed nonconnection cannot revoke established readiness')
  h.close('close', 'old-attempt', { established: true })
  h.setConnected(false)
  assert.equal(h.context._serverReady, false)
  h.advance(1)
  h.enqueue('queued-while-disconnected')
  h.delivery.flushDurable()
  assert.equal(h.sent.length, 1)

  const metadata = deferred()
  h.context.loadLocallyBoundProjects = () => metadata.promise
  h.setConnected(true)
  const welcoming = h.welcome()
  h.delivery.flushDurable()
  metadata.resolve([])
  await welcoming
  h.delivery.flushDurable()
  assert.deepEqual(h.sent, ['unacked-before-disconnect', 'unacked-before-disconnect', 'queued-while-disconnected'])
  assert.equal(h.outbox.get('unacked-before-disconnect').attempts, 2)
  h.advance(119999)
  h.delivery.flushDurable()
  assert.equal(h.sent.length, 3, 'welcome does not reset the original retry deadline')
  h.advance(2)
  h.delivery.flushDurable()
  assert.equal(h.outbox.get('unacked-before-disconnect').attempts, 3, 'normal unanswered retry still occurs')
  await h.message({ type: DAEMON_OUTBOX_ACK_TYPE, outbox_id: 'unacked-before-disconnect' }, 'new-attempt')
  await h.message({ type: DAEMON_OUTBOX_ACK_TYPE, outbox_id: 'queued-while-disconnected' }, 'new-attempt')
  h.delivery.flushDurable()
  assert.equal(h.outbox.pendingCount(), 0)
})
