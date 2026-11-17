// A deploy keeps an unchanged broker running, so a new server's broker
// connection can complete as soon as evaluation yields. On 2026-11-11
// (c81e65ac4) a module-level await at unified-server.mjs:7183 held evaluation
// open, the broker's connect callback called releaseHeldNotifications before
// its `const` was initialized, and the server crash-looped until the deploy
// rolled back. A whole-server boot against a local broker did not reproduce it:
// whether the broker or the awaited work finishes first depends on the machine.
// Check the structural repair: connect after initialization, and wait for map
// capture in requests instead of suspending module evaluation.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { runInNewContext } from 'node:vm'
import { createSourceMapArchiveGate } from './lib/source-map-archive.mjs'
import { createHeldNotifications } from './lib/held-notifications.mjs'
import { createAgentRuntimeStatusStore } from './lib/agent-runtime-status.mjs'

const ts = createRequire(import.meta.url)('typescript')
const express = createRequire(import.meta.url)('express')
const file = join(dirname(fileURLToPath(import.meta.url)), 'unified-server.mjs')

function moduleLevelAwaits(sf) {
  const lines = []
  const visit = (node, inFunction) => {
    const fn = inFunction || ts.isFunctionLike(node)
    if (!fn && (node.kind === ts.SyntaxKind.AwaitExpression || (ts.isForOfStatement(node) && node.awaitModifier))) {
      lines.push(sf.getLineAndCharacterOfPosition(node.getStart()).line + 1)
    }
    ts.forEachChild(node, child => visit(child, fn))
  }
  visit(sf, false)
  return lines
}

const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)

function callNamed(name) {
  const calls = []
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.getText(sf) === name) calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.equal(calls.length, 1, `expected one ${name} call; update the startup check if its name changes`)
  return calls[0]
}

test('broker starts after module initialization in the final listen callback', () => {
  const broker = callNamed('createFleetBroker')
  const listen = callNamed('server.listen')
  let callback = broker.parent
  while (callback && !ts.isFunctionLike(callback)) callback = callback.parent
  assert.ok(callback && callback.parent === listen, 'broker must connect inside the listen callback, after module initialization')
  assert.equal(sf.statements.at(-1).expression, listen, 'listen must follow every module definition')

  const definitions = new Map()
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) definitions.set(declaration.name.getText(sf), declaration)
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      definitions.set(statement.name.text, statement)
    } else if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) definitions.set(binding.name.text, binding)
      }
    }
  }
  for (const name of ['heldNotifications', 'releaseHeldNotifications', 'startDaemonBrokerLink', 'dispatchDaemonMessage', 'handleDaemonGone', 'daemonConnections']) {
    assert.ok(definitions.has(name), `missing startup dependency ${name}`)
    assert.ok(definitions.get(name).end < listen.getStart(), `${name} must be initialized before the broker starts`)
  }
})

test('source-map capture does not suspend module evaluation while assets are registered', () => {
  const archive = callNamed('archiveServedSourceMaps')
  const mount = sf.statements.find(statement => statement.pos <= archive.pos && statement.end >= archive.end)
  assert.ok(mount, 'source-map capture must have a module statement')
  const firstLine = sf.getLineAndCharacterOfPosition(mount.getStart()).line + 1
  const lastLine = sf.getLineAndCharacterOfPosition(mount.end).line + 1
  const awaits = moduleLevelAwaits(sf).filter(line => line >= firstLine && line <= lastLine)
  assert.deepEqual(awaits, [], `source-map capture suspends module evaluation at line(s) ${awaits.join(', ')}`)
})

test('a notification held before the broker connects is published on connection', async () => {
  // Execute the server's actual notification and startup wiring. Only the
  // broker connection and external effects are controlled; no retry timer can
  // mask a missing release on the initial connection.
  const declaration = name => {
    const matches = sf.statements.filter(statement =>
      (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
      || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(item => item.name.getText(sf) === name)))
    assert.equal(matches.length, 1, `expected one server declaration for ${name}`)
    return matches[0].getText(sf)
  }
  let brokerStart = callNamed('createFleetBroker')
  while (brokerStart && !ts.isIfStatement(brokerStart)) brokerStart = brokerStart.parent
  assert.equal(brokerStart?.expression.getText(sf), 'serverRuntimeConfig.broker')

  let connect
  const connection = new Promise(resolve => { connect = resolve })
  let observeRelease
  const released = new Promise(resolve => { observeRelease = resolve })
  const published = []
  const notifications = runInNewContext([
    ...['fleetBroker', 'daemonBrokerLink', 'notificationMsgId', 'publishAgentNotification', 'requestWake', 'heldNotifications', 'releaseHeldNotifications'].map(declaration),
    `function startBroker() { ${brokerStart.getText(sf)} }`,
    '({ startBroker, requestWake, heldNotifications })',
  ].join('\n'), {
    createHeldNotifications,
    runtimeStatusStore: createAgentRuntimeStatusStore(),
    createFleetBroker: () => connection,
    startDaemonBrokerLink: async () => ({}),
    serverRuntimeConfig: { broker: { url: 'nats://127.0.0.1:4222' } },
    brokerPasswordEnvironment: {},
    fleetStore: { getAgent: async id => ({ id }), getInboxDeliveryCount: async () => 1 },
    hostedEvents: null,
    cloudMachineWake: null,
    isReservedShellAgent: () => false,
    controlPlaneTraces: { append() {} },
    recordNotificationOutcome: async (item, change) => { if (change.delivery === 'notified') observeRelease(item) },
    console: { log() {}, error(message) { throw new Error(message) } },
  })
  notifications.startBroker()
  const result = await notifications.requestWake('fleet:startup-check', 'held startup notification', null, 'startup-check', { sourceEventId: 42 })
  assert.equal(result.status, 'notification-held')
  assert.equal(notifications.heldNotifications.size(), 1)
  assert.equal(published.length, 0, 'the disconnected broker cannot receive the notification')

  connect({
    connected: () => true,
    onReconnect() {},
    transport: {},
    publishNotification: async notification => { published.push(notification); return { class: 'msg', duplicate: false } },
    readerSymptom: async () => null,
  })
  let timer
  try {
    await Promise.race([
      released,
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('held notification was not released when the broker connected')), 500) }),
    ])
  } finally { clearTimeout(timer) }
  assert.equal(notifications.heldNotifications.size(), 0)
  assert.equal(published.length, 1)
  assert.equal(published[0].agentId, 'fleet:startup-check')
  assert.equal(published[0].text, 'held startup notification')
  assert.equal(published[0].msgId, '42:fleet:startup-check')
})

for (const [label, archiveReady, expectedWarnings] of [
  ['never settles', new Promise(() => {}), 1],
  ['already finished', Promise.resolve(), 0],
]) {
  test(`assets are served when source-map capture ${label}`, async t => {
    const gate = callNamed('createSourceMapArchiveGate')
    assert.equal(gate.parent.expression.getText(sf), 'app.use', 'the server must mount the bounded gate')
    assert.equal(gate.arguments[0].getText(sf), 'sourceMapsReady')

    const warnings = []
    const app = express()
    app.get('/api/health', (req, res) => res.json({ ok: true }))
    app.use(createSourceMapArchiveGate(archiveReady, { maxWaitMs: 20, onTimeout: detail => warnings.push(detail) }))
    // Serve a shipped client asset through Express, without a synthetic page.
    const publicDir = fileURLToPath(new URL('../public/', import.meta.url))
    app.use(express.static(publicDir, { index: false }))
    const server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
    const base = `http://127.0.0.1:${server.address().port}`
    assert.equal((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })).status, 200)
    const expected = readFileSync(join(publicDir, 'deepgram-capture-worklet.js'), 'utf8')
    const getAsset = async () => {
      const response = await fetch(`${base}/deepgram-capture-worklet.js`, { signal: AbortSignal.timeout(1000) })
      assert.equal(response.status, 200)
      assert.equal(await response.text(), expected)
    }
    await Promise.all([getAsset(), getAsset()])
    await getAsset()
    assert.equal(warnings.length, expectedWarnings, 'one timeout report across concurrent and later requests')
    if (expectedWarnings) {
      assert.ok(warnings[0].elapsedMs >= 20)
      assert.equal(warnings[0].maxWaitMs, 20)
    }
  })
}
