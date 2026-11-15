import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

test('port selection probes only requested interfaces; default still probes both families', async () => {
  const hosts = []
  mock.module('net', { defaultExport: { createServer: () => ({
    once() {}, listen(port, host, cb) { hosts.push(host); cb() }, close(cb) { cb() },
  }) } })
  const { findFreePort } = await import('../../cli/lib/dev-vite.mjs')
  assert.equal(await findFreePort(5190, ['127.0.0.1']), 5190)
  assert.deepEqual(hosts.splice(0), ['127.0.0.1'])
  assert.equal(await findFreePort(5190), 5190)
  assert.deepEqual(hosts, ['0.0.0.0', '::'])
})
test('detached server honors explicit environment without inherited secrets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-spawn-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entry = join(root, 'server.mjs')
  writeFileSync(entry, '')
  let captured
  let unrefs = 0
  mock.module('child_process', { namedExports: {
    execFileSync,
    execSync: () => assert.fail('must not reclaim a port'),
    spawn: (cmd, args, options) => { captured = options; return { pid: 99999999, unref() { unrefs++ } } },
  } })
  const { spawnDetachedServer } = await import('../../cli/lib/server-start.mjs')
  spawnDetachedServer({ serverScript: entry, port: 5190, baseEnv: { PATH: '/bin' }, env: { HOST: '127.0.0.1', TLDA_DEV_SERVER: '1' } })
  assert.deepEqual(captured.env, { PATH: '/bin', HOST: '127.0.0.1', TLDA_DEV_SERVER: '1', PORT: '5190', TMUX: undefined, TMUX_PANE: undefined })
  assert.equal(captured.detached, true)
  assert.deepEqual(captured.stdio, ['ignore', 'ignore', 'ignore'])
  assert.equal(unrefs, 1)
  spawnDetachedServer({ serverScript: entry, port: 5190, keepAlive: true })
  assert.equal(unrefs, 1, 'foreground keeps the OS child referenced')
})
