import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import Database from 'better-sqlite3'
import { parse } from 'espree'
import { daemonAddress } from '../../shared/agent-move-target.mjs'
import { rejectMatchingWsRequests } from '../../shared/ws-request-policy.mjs'
import { initializeRecipientRefs, sha256Buffer } from '../../shared/inbox-reference-materialization.mjs'
import { FleetStore } from './fleet-store.mjs'
import { createDaemonRpcSender } from './spawn-launch-rpc.mjs'

const source = fs.readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true })
const names = ['rpcErrorMessage', 'isTransientRpcError', 'failPendingRpcsForDaemon',
  'waitForDaemonReady', 'notifyDaemonReady', 'materializeRecipientAttachment', 'patchRecipientAttachmentState']
const declarations = names.map(name => {
  const node = ast.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === name)
  assert.ok(node, name)
  return source.slice(...node.range)
}).join('\n')

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

for (const [crashAt, legacy] of [['download', false], ['written', false], ['written', true]]) test(
  legacy ? 'a legacy attachment can be written but is refused after a daemon restart'
    : `running attachment survives a new daemon process after ${crashAt}`, { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'tlda-attachment-restart-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new FleetStore(join(root, 'fleet.sqlite'), { taskDoc: false })
  t.after(() => store.close())
  const bytes = Buffer.from('restart replay preserves this exact attachment\n')
  const downloaded = deferred()
  let requests = 0
  const http = createServer((req, res) => {
    requests++
    if (crashAt === 'download' && requests === 1) { downloaded.resolve(); return }
    res.end(bytes)
  })
  http.listen(0, '127.0.0.1'); await once(http, 'listening')
  t.after(() => { http.closeAllConnections(); http.close() })
  const url = `http://127.0.0.1:${http.address().port}`
  const attachment = { type: 'file', id: 0, name: 'proof.txt', url: `${url}/proof.txt`, size: bytes.length, sha256: sha256Buffer(bytes) }
  const recipient = 'fleet:recipient'
  const eventTimestamp = '2026-09-01T23:59:59.000Z'
  const event = await store.insertEventRecord({ type: 'chat', timestamp: eventTimestamp,
    from: 'fleet:sender', to: [recipient], text: '{{att:0}}', unread: false,
    metadata: initializeRecipientRefs({}, recipient, [attachment]),
  }, { notify: false })
  const daemonConnections = new Map(), pendingRpcs = new Map(), pendingRpcFailureTimers = new Map(), daemonReadyWaiters = new Map()
  const classified = deferred()
  let sender
  const server = runInNewContext(`${declarations}\n({ ${names.join(', ')} })`, {
    Error, Promise, setTimeout, clearTimeout, daemonAddress, rejectMatchingWsRequests,
    daemonConnections, pendingRpcs, pendingRpcFailureTimers, daemonReadyWaiters,
    DAEMON_RPC_RECONNECT_GRACE_MS: 1,
    fleetStore: { getAgent: async () => ({ id: recipient }), updateRecipientAttachment: (...args) => store.updateRecipientAttachment(...args) },
    agentRouteOrError: async () => ({ seat: { daemon_key: 'recipient:testing' } }),
    getFleetServerUrl: () => url,
    sendDaemonDurable: (...args) => sender.durable(...args, { totalDeadlineMs: 10000 }),
    broadcastEvent() {}, replaceMaterializedPlaceholder: async () => {},
  })
  sender = createDaemonRpcSender({ daemonConnections, pendingRpcs, daemonWelcomeSeenAt: new Map(),
    waitForDaemonReady: server.waitForDaemonReady,
    isTransientRpcError(error) { classified.resolve(); return server.isTransientRpcError(error) },
    logSpawnDaemonMiss() {}, reconnectGraceMs: 1,
  })
  t.after(() => {
    for (const timer of pendingRpcFailureTimers.values()) clearTimeout(timer)
    for (const waiters of daemonReadyWaiters.values()) for (const waiter of waiters) clearTimeout(waiter.timer)
  })
  const frames = [], replayLogs = [], written = deferred()
  const dbPath = join(root, 'executions.sqlite')
  const refs = join(root, 'refs')
  function startDaemon(first) {
    const code = `
      import { createMachineRpc } from ${JSON.stringify(new URL('../../daemon/machine-rpc.mjs', import.meta.url).href)};
      import { createLocalArtifacts } from ${JSON.stringify(new URL('../../daemon/local-artifacts.mjs', import.meta.url).href)};
      const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [${JSON.stringify(first ? eventTimestamp : '2026-09-03T00:00:01.000Z')}])) } };
      const rpc = createMachineRpc({ executionDbPath: ${JSON.stringify(dbPath)}, sendMsg: message => process.send(message),
        log: { info: line => process.send({ type: 'replay-log', line }) } });
      const handlers = createLocalArtifacts({ getFleetServerUrl: () => ${JSON.stringify(url)} }).handlers;
      const materialize = handlers['materialize-attachment'];
      handlers['materialize-attachment'] = async request => {
        const result = await materialize(request);
        if (${first && crashAt === 'written'}) { process.send({ type: 'written', result }); await new Promise(() => {}); }
        return result;
      };
      rpc.register(handlers);
      process.on('message', request => rpc.handleRpc(request));
      process.send({ type: 'ready' });
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, TLDA_INBOX_REFS_DIR: refs }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const ready = deferred()
    child.on('message', message => {
      if (message.type === 'ready') ready.resolve()
      else if (message.type === 'written') written.resolve(message.result)
      else if (message.type === 'replay-log') replayLogs.push(message.line)
      else if (message.type === 'rpc-reply') {
        const pending = pendingRpcs.get(message.id)
        if (message.error) pending?.reject(new Error(message.error))
        else pending?.resolve(message.result)
      }
    })
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit') } })
    return { child, ready: ready.promise }
  }
  function connect(child) {
    daemonConnections.set('recipient:testing', { readyState: 1, send(raw) {
      const frame = JSON.parse(raw); frames.push(frame); child.send(frame)
    } })
  }
  const old = startDaemon(true); await old.ready; connect(old.child)
  const settling = server.materializeRecipientAttachment({ eventId: event.id, eventTimestamp: legacy ? undefined : eventTimestamp,
    recipientId: recipient, sourceAgent: 'fleet:sender', attachment })
  const firstResult = crashAt === 'download' ? (await downloaded.promise, null) : await written.promise
  const db = new Database(dbPath, { readonly: true }); t.after(() => db.close())
  assert.equal(db.prepare('SELECT status FROM daemon_rpc_executions WHERE request_id = ?').get(frames[0].id).status, 'running')
  assert.equal(store.getEventById(event.id).metadata.recipient_refs[recipient].attachments['0'].state, 'pending')
  const stamp = firstResult && fs.statSync(firstResult.path)
  assert.deepEqual(replayLogs, [], 'initial execution is not a restart replay')
  old.child.kill('SIGTERM'); await once(old.child, 'exit')
  daemonConnections.delete('recipient:testing')
  server.failPendingRpcsForDaemon('recipient', 'testing', 'daemon gone (daemon-bye)')
  await classified.promise
  const next = startDaemon(false); await next.ready; connect(next.child); server.notifyDaemonReady('recipient:testing')
  await settling
  const ref = store.getEventById(event.id).metadata.recipient_refs[recipient].attachments['0']
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[1], frames[0], 'same durable request and timestamp, not a fresh send')
  if (legacy) {
    assert.deepEqual(replayLogs, [], 'a refused replay is not reported as executed')
    assert.equal(ref.state, 'failed')
    assert.match(ref.error, /indeterminate after process restart; operation was not replayed/)
    assert.equal(requests, 1, 'restarted process never invokes the download handler')
    assert.equal(db.prepare('SELECT status FROM daemon_rpc_executions WHERE request_id = ?').get(frames[0].id).status, 'running')
    assert.deepEqual(fs.readFileSync(firstResult.path), bytes)
    assert.equal(fs.statSync(firstResult.path).ino, stamp.ino)
    assert.equal(fs.existsSync(join(refs, 'fleet:sender', '2026-09-03')), false)
    return
  }
  assert.equal(ref.state, 'available', ref.error)
  assert.deepEqual(replayLogs, [`[rpc] replay after restart op=materialize-attachment request_id=${frames[0].id} outcome=success`])
  assert.equal(ref.localPath, join(refs, 'fleet:sender', '2026-09-01', `event-${event.id}`, 'proof.txt'))
  assert.deepEqual(fs.readFileSync(ref.localPath), bytes)
  assert.equal(ref.sha256, attachment.sha256)
  assert.equal(ref.size, bytes.length)
  assert.equal(db.prepare('SELECT status FROM daemon_rpc_executions WHERE request_id = ?').get(frames[0].id).status, 'terminal')
  if (stamp) {
    assert.equal(ref.localPath, firstResult.path)
    assert.equal(fs.statSync(ref.localPath).mtimeMs, stamp.mtimeMs)
    assert.equal(fs.statSync(ref.localPath).ino, stamp.ino, 'existing verified file was not replaced')
  }
})
