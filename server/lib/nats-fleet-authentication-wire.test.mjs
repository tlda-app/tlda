// Where a deployment requires fleet authentication, daemons and agents' MCPs
// reach the broker through /nats with the same credential /ws/fleet takes.
// A real daemon transport carrying the operator token is admitted and
// welcomed; with no token it never reaches the broker.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from './test-support/broker-daemon.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'
import { upgradeStatus } from './test-support/upgrade-status.mjs'

const OPERATOR_TOKEN = 'nats-wire-operator'

test('with fleet authentication required, a daemon with the operator token is welcomed through /nats', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nats-fleet-auth-'))
  const broker = await startTestBroker(dir)
  appendFileSync(join(broker.configDir, 'server.yaml'), 'tokenGating: true\ntokensFromEnvironmentOnly: true\nrequireFleetAuthentication: true\n')
  const saved = { ...process.env }
  Object.assign(process.env, broker.serverEnv, {
    TLDA_TOKEN_AGENT: OPERATOR_TOKEN, TLDA_CLASSROOM_DB: join(dir, 'classroom.db'),
    TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem'),
  })
  let server
  try { server = await startServer({ port: await unusedPort(), projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') }) }
  finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved) }
  let daemon = null
  t.after(async () => {
    await daemon?.close()
    await stopServer(server)
    broker.stop()
    removeTempDir(dir)
  })

  assert.equal(await upgradeStatus(server.origin, '/nats'), 401, 'no credential, no broker')
  assert.equal(await upgradeStatus(server.origin, '/nats?token=wrong'), 401, 'a wrong credential, no broker')

  daemon = await openDaemonSocket({ brokerHttpUrl: server.origin, token: OPERATOR_TOKEN, dir, machineId: 'auth', envName: 'test' })
  const welcome = await helloAndWelcome(daemon, { machineId: 'auth', envName: 'test' })
  assert.equal(welcome.type, 'daemon-welcome')
})
