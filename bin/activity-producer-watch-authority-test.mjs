import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { sendActivityEvents } from '../agent-runtime/activity-send.mjs'
import { createDaemonBrokerTransport } from '../daemon/broker-transport.mjs'
import { createHarnessRuntime } from '../daemon/harness-runtime.mjs'
import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'
import { FleetStore } from '../server/lib/fleet-store.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-activity-producer-'))
const bufferPath = path.join(dir, 'daemon-broker-buffer.sqlite')
const fleetDbPath = path.join(dir, 'fleet.db')
let transport = null
let store = null

try {
  const daemonIdentity = { machineId: 'mini', envName: 'default', daemonKey: 'mini:default' }
  const agent = {
    id: 'fleet:aaaa1111',
    friendly_name: 'activity-producer-test',
    human: false,
    dead: false,
    machine_id: 'mini',
    env_name: 'default',
    daemon_key: 'mini:default',
    session_id: 'rollout-local-identity',
    session_ids: ['rollout-local-identity'],
    cwd: dir,
    metadata: { kind: 'codex', model: 'gpt-test' },
  }

  let livePaneCalls = 0
  const harnessRuntime = createHarnessRuntime({
    log: { warn() {}, error() {} },
    execFileImpl: (_cmd, _args, _opts, cb) => {
      livePaneCalls += 1
      cb(new Error('live pane lookup must not run'))
    },
  })
  assert.equal(Object.hasOwn(harnessRuntime.harnessForAgent(agent).activity, 'resolve' + 'Jsonl'), false)
  assert.equal(livePaneCalls, 0)

  // Never started: the broker is unreachable, so the event waits on disk.
  transport = createDaemonBrokerTransport({
    serverUrl: 'http://127.0.0.1:1', token: null, daemonKey: daemonIdentity.daemonKey,
    bufferFile: bufferPath, onFrame() {}, log: { info() {}, warn() {}, error() {} },
  })
  assert.equal(sendActivityEvents(agent.id, [{
    tool: 'inbox',
    arg: 'current-task',
    input: { view: 'current-task' },
    ts: '2026-07-21T00:00:01.000Z',
  }], msg => transport.send(msg)), true)
  const pending = transport.buffered(10).map(row => ({ subject: row.subject, payload: JSON.parse(row.payload) }))
  assert.equal(pending.length, 1)
  assert.equal(pending[0].subject, 'up.mini:default.other')
  assert.equal(pending[0].payload.type, 'activity-event')
  assert.equal(pending[0].payload.agent_id, agent.id)

  store = new FleetStore(fleetDbPath, { taskDoc: false })
  await store.upsertAgent({
    id: agent.id,
    friendly_name: agent.friendly_name,
    labels: [],
    registered_at: '2026-07-21T00:00:00.000Z',
    last_seen: '2026-07-21T00:00:00.000Z',
    dead: false,
    human: false,
    is_manager: false,
    metadata: { kind: 'codex', model: 'gpt-test' },
  })
  await store.share(buildDaemonActivityRecord(pending[0].payload))
  console.log('activity-producer-watch-authority-test: ok')
} finally {
  await transport?.close?.()
  store?.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
}
