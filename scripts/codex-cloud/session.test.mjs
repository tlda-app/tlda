import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprint, installed, prepare, sessionEnv, start, startArgs } from './session.mjs'
import { install } from './install.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-session-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'patches'))
  for (const f of ['package.json', 'package-lock.json']) writeFileSync(join(root, f), '{}')
  return root
}
function dependencies(root) {
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  for (const bin of ['vite', 'tsc']) writeFileSync(join(root, 'node_modules/.bin', bin), '')
}
test('frozen install receipt skips only unchanged inputs; failed install leaves no receipt', async t => {
  const root = fixture(t)
  let calls = 0
  const launch = (cmd, args, options) => {
    calls++
    assert.equal(cmd, 'npm')
    assert.deepEqual(args, ['ci', '--foreground-scripts', '--no-audit', '--no-fund'])
    assert.equal(options.env.TLDA_ENV, 'codex-build')
    dependencies(root)
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('exit', calls === 1 ? 9 : 0))
    return child
  }
  assert.equal(await install(root, { launch, measure: () => 100 }), 9)
  assert.equal(installed(root), false)
  assert.equal(await install(root, { launch, measure: () => 100 }), 0)
  assert.equal(installed(root), true)
  assert.equal(await install(root, { launch, measure: () => 100 }), 0)
  assert.equal(calls, 2)
  writeFileSync(join(root, 'package-lock.json'), '{"changed":true}')
  assert.equal(installed(root), false)
  assert.throws(() => start(root), /Dependencies absent or changed/)
})
test('setup isolates endpoints, refuses changed config and bounds disk before npm', async t => {
  const root = fixture(t)
  const env = sessionEnv(root, { PATH: '/bin', TLDA_SERVER: 'https://production.invalid', FLEET_ID: 'parent', CLAUDE_SESSION_ID: 'parent' })
  assert.equal(env.TLDA_SERVER, undefined)
  assert.equal(env.FLEET_ID, undefined)
  assert.equal(env.CLAUDE_SESSION_ID, undefined)
  const config = JSON.parse(readFileSync(join(prepare(root), 'daemon.yaml')))
  assert.equal(config.environments.values['codex-build'].database, 'http://127.0.0.1:5190')
  await assert.rejects(install(root, { measure: () => 6 * 1024 ** 3, launch: () => assert.fail('must not spawn') }), /budget exhausted/)
  writeFileSync(join(prepare(root), 'server.yaml'), 'changed')
  assert.throws(() => prepare(root), /Refusing to overwrite/)
})
test('checkout dotenv cannot reintroduce production configuration', t => {
  const root = fixture(t)
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    writeFileSync(join(root, file), 'TEST_ONLY=1')
    assert.throws(() => prepare(root), /refuses checkout .env/)
    rmSync(join(root, file))
  }
})
test('start uses only existing loopback launcher; status and stop do not require a fresh receipt', t => {
  const root = fixture(t)
  dependencies(root)
  writeFileSync(join(root, 'node_modules/.codex-install-receipt'), fingerprint(root))
  for (const verb of ['start', 'status', 'stop', 'url']) {
    assert.equal(start(root, verb, (cmd, args, options) => {
      assert.equal(cmd, process.execPath)
      assert.deepEqual(args, startArgs(root, verb))
      assert.deepEqual(args.slice(1), ['serve', verb, '--loopback', '--state-dir', join(root, '.tlda-codex/previews')])
      assert.equal(options.cwd, root)
      return { status: 7 }
    }), 7)
  }
  assert.throws(() => startArgs(root, '--sandbox'), /Expected/)
  writeFileSync(join(root, 'patches/change.patch'), 'patch')
  assert.equal(installed(root), false)
  assert.equal(start(root, 'stop', () => ({ status: 0 })), 0)
  assert.equal(existsSync(join(root, '.tlda-codex/previews')), false)
})
