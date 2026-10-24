// A server.yaml carrying the broker section starts this server, which reads
// nothing from it: the section is installed before the broker cutover, so the
// server before it and the one after it run on the same file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('a server starts on the documented broker section and reads nothing from it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-config-accepted-'))
  const readme = readFileSync(new URL('../../scripts/imac-role/README.md', import.meta.url), 'utf8')
  const section = readme.match(/```yaml\n(broker:\n[\s\S]*?)```/)?.[1]
  assert.ok(section, 'scripts/imac-role/README.md documents no broker section')
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'server.yaml'), section)
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  const saved = { ...process.env }
  // Plain HTTP whatever certificate this machine has, and this config and its
  // one environment, whatever the caller's.
  Object.assign(process.env, { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'wire-test', TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem') })
  const port = await unusedPort()
  let server
  try {
    server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') })
  } finally {
    for (const key of ['TLDA_CONFIG_DIR', 'TLDA_ENV', 'TLDA_TLS_CERT', 'TLDA_TLS_KEY']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]
    }
  }
  t.after(async () => { await stopServer(server); rmSync(dir, { recursive: true, force: true }) })
  const health = await fetch(`${server.origin}/api/health`).then(r => r.json())
  assert.equal(health.ok, true, JSON.stringify(health))
  assert.doesNotMatch(server.output(), /\[broker\]|nats:\/\//, 'nothing in this release reads the section')
})
