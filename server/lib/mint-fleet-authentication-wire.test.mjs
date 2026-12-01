// Where a deployment requires fleet authentication, the agent launcher's own
// mint reaches the fleet socket with the operator credential the other fleet
// clients send, and a launcher with none is still refused.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { wsMintShell } from '../../agent-launch/register.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

const OPERATOR_TOKEN = 'mint-wire-operator'

test('with fleet authentication required, a mint with the operator credential gets a fleet id; one without is refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mint-fleet-auth-'))
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, requireFleetAuthentication: true }))
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  Object.assign(process.env, {
    TLDA_CONFIG_DIR: configDir,
    TLDA_TOKEN_AGENT: OPERATOR_TOKEN,
    TLDA_CLASSROOM_DB: join(dir, 'classroom.db'),
    TLDA_TLS_CERT: join(dir, 'no-cert.pem'),
    TLDA_TLS_KEY: join(dir, 'no-key.pem'),
  })
  // The synthetic config defines only wire-test: an inherited environment name
  // (an agent's TLDA_ENV) must reach neither the launcher nor the server.
  delete process.env.TLDA_TOKEN
  delete process.env.TLDA_ENV
  const port = await unusedPort()
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') })
  t.after(async () => {
    await stopServer(server)
    rmSync(dir, { recursive: true, force: true })
  })
  const api = server.origin
  const mint = name => wsMintShell({ api, name, kind: 'claude', machineId: 'wire', envName: 'wire-test', timeoutMs: 20_000 })

  // The launcher holds no credential: the fleet socket refuses the upgrade.
  await assert.rejects(mint('mint-anonymous'), /401/)

  // The operator credential, resolved as the launcher resolves it (getRwToken).
  process.env.TLDA_TOKEN = OPERATOR_TOKEN
  const minted = await mint('mint-authenticated')
  assert.match(minted?.server_agent_id || '', /^fleet:/, `mint returned ${JSON.stringify(minted)}`)
})
