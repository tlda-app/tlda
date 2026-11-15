import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('launcher keeps config, home, data, leases and scratch API local without spawning or listening', async t => {
  // Real path: git and the launcher report /private/tmp where TMPDIR says /tmp.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-loopback-test-')))
  const previous = process.cwd()
  t.after(() => { process.chdir(previous); mock.restoreAll(); rmSync(root, { recursive: true, force: true }) })
  execFileSync('git', ['init', '-b', 'fixture'], { cwd: root, stdio: 'ignore' })
  process.chdir(root)
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist/index.html'), 'not opened in a browser')
  const state = join(root, 'state')
  let spawned
  const fail = () => assert.fail('host configuration or tailnet must not be consulted')
  mock.module('../../shared/config.mjs', { namedExports: { hasTls: true, CONFIG_DIR: '/unused-host-config', resolveConfig: fail, loadServerConfig: fail } })
  mock.module('../../cli/lib/share-url.mjs', { namedExports: { findTailscaleIPv4: fail } })
  mock.module('../../cli/lib/dev-vite.mjs', { namedExports: { resolveRepoRoot: () => root, findFreePort: async (port, hosts) => {
    assert.equal(port, 5190); assert.deepEqual(hosts, ['127.0.0.1']); return 5192
  } } })
  mock.module('../../cli/lib/server-start.mjs', { namedExports: { spawnDetachedServer: options => {
    spawned = options
    writeFileSync(options.pidFile, '99999999')
    return 99999999
  } } })
  // Do not probe the host PATH/NATS_SERVER or open real broker sockets.
  // Exercise both discovery outcomes explicitly, regardless of installed tools.
  let brokerAvailable = false
  let brokerLookups = 0
  const brokerStarts = []
  const brokerStops = []
  const broker = { pid: 99999998, port: 14222, password: 'fixture-password',
    serverYaml: ['broker:', '  url: nats://127.0.0.1:14222'] }
  mock.module('../../cli/lib/preview-broker.mjs', { namedExports: {
    natsServerBinary: () => {
      brokerLookups++
      return brokerAvailable
        ? { path: '/fixture/nats-server', version: 'fixture-version' }
        : { path: null, tried: '/fixture/nats-server', error: 'fixture-unavailable' }
    },
    startPreviewBroker: async options => {
      assert.equal(brokerAvailable, true, 'unavailable broker must not start')
      brokerStarts.push(options)
      return broker
    },
    stopPreviewBroker: dir => { brokerStops.push(dir); return brokerAvailable ? broker.pid : null },
  } })
  const requests = []
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:5192')
    requests.push({ url, options })
    return new Response('{}', { status: 200 })
  })
  const { cmdServeWorktree, worktreeBranch, seedScratchProject } = await import('../../cli/lib/dev-worktree.mjs')
  const branch = worktreeBranch()
  await assert.rejects(cmdServeWorktree(['start', '--foreground']), /requires|requiring --loopback/)
  for (const option of ['--sandbox', '--real-fleet', '--gated', '--project=x']) {
    await assert.rejects(cmdServeWorktree(['start', '--loopback', '--state-dir', state, option]), /refuses/)
  }
  await assert.rejects(cmdServeWorktree(['reap-orphans', '--loopback', '--state-dir', state]), /refuses/)
  assert.equal(existsSync(state), false)
  for (const heap of ['', '0', '-1', '1.5', '6144 --require=/tmp/preload.cjs', '9007199254740992']) {
    await assert.rejects(cmdServeWorktree(['start', '--loopback', '--state-dir', state, `--heap-mib=${heap}`]), /positive integer/)
  }
  await assert.rejects(cmdServeWorktree(['start', '--loopback', '--state-dir', state, '--heap-mib']), /positive integer/)
  await assert.rejects(cmdServeWorktree(['start', '--heap-mib=6144']), /requires --loopback/)
  assert.equal(existsSync(state), false)
  const oldOptions = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--require=/nonexistent-preload.cjs'
  t.after(() => { if (oldOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldOptions })
  writeFileSync(join(root, '.env'), 'TEST_ONLY=1')
  await assert.rejects(cmdServeWorktree(['start', '--loopback', '--state-dir', state, '--no-build']), /refuses checkout .env/)
  rmSync(join(root, '.env'))
  await cmdServeWorktree(['start', '--loopback', '--state-dir', state, '--no-build', '--json'])
  assert.equal(spawned.env.HOST, '127.0.0.1')
  assert.equal(spawned.env.GIT_CEILING_DIRECTORIES, join(state, branch))
  assert.equal(spawned.env.FLEET_WEBHOOK_URL, '')
  assert.equal(spawned.env.TMPDIR, join(state, branch, 'tmp'))
  const working = join(spawned.env.PROJECTS_DIR, 'nested', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  assert.equal(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: working, encoding: 'utf8' }).trim(), root)
  const gitEnv = { ...process.env, GIT_CEILING_DIRECTORIES: spawned.env.GIT_CEILING_DIRECTORIES }
  assert.throws(() => execFileSync('git', ['rev-parse', '--git-dir'], { cwd: working, env: gitEnv, stdio: 'pipe' }))
  execFileSync('git', ['init', '-b', 'main'], { cwd: working, env: gitEnv, stdio: 'pipe' })
  assert.equal(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: working, env: gitEnv, encoding: 'utf8' }).trim(), working)
  assert.equal(spawned.reclaimPort, false)
  assert.deepEqual(Object.keys(spawned.baseEnv).filter(k => !['PATH', 'LANG', 'LC_ALL', 'TMPDIR'].includes(k)), [])
  for (const key of ['HOME', 'TLDA_CONFIG_DIR', 'PROJECTS_DIR', 'TLDA_FLEET_DB', 'TLDA_CLASSROOM_DB', 'TLDA_TLS_CERT', 'TLDA_TLS_KEY', 'TLDA_TLS_CERT_TAILNET', 'TLDA_TLS_KEY_TAILNET']) {
    assert.ok(spawned.env[key].startsWith(`${state}/`), key)
  }
  assert.equal(readFileSync(join(spawned.env.TLDA_CONFIG_DIR, 'server.yaml'), 'utf8'), '')
  assert.match(readFileSync(join(spawned.env.TLDA_CONFIG_DIR, 'daemon.yaml'), 'utf8'), /licenseKey: ""/)
  const leases = JSON.parse(readFileSync(join(state, 'leases.json')))
  assert.equal(leases.leases[0].owner.id, 'disposable-preview')
  const edit = requests.find(r => r.url.endsWith('/source-room/files'))
  assert.equal(JSON.parse(edit.options.body).expectedRevision, null)
  assert.equal(requests.length, 4)
  await cmdServeWorktree(['stop', '--loopback', '--state-dir', state, '--json'])
  assert.equal(existsSync(join(state, branch)), false)
  assert.equal(JSON.parse(readFileSync(join(state, 'leases.json'))).leases.length, 0)
  // Exercise the actual build spawn with a tiny Node executable, not a Vite build.
  const vite = join(root, 'node_modules/.bin/vite')
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  const measurement = join(root, 'heap.json')
  writeFileSync(vite, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(measurement)}, JSON.stringify({ options: process.env.NODE_OPTIONS, heap: require('node:v8').getHeapStatistics().heap_size_limit / 1048576, token: process.env.TLDA_TOKEN }))
`)
  chmodSync(vite, 0o755)
  await cmdServeWorktree(['start', '--loopback', '--state-dir', state, '--heap-mib=6144', '--json'])
  const built = JSON.parse(readFileSync(measurement, 'utf8'))
  assert.equal(built.options, '--max-old-space-size=6144')
  assert.ok(built.heap >= 6144 && built.heap < 6400, JSON.stringify(built))
  assert.equal(built.token, undefined)
  assert.equal(spawned.baseEnv.NODE_OPTIONS, '--max-old-space-size=6144')
  assert.deepEqual(Object.keys(spawned.baseEnv).filter(k => !['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'NODE_OPTIONS'].includes(k)), [])
  await cmdServeWorktree(['stop', '--loopback', '--state-dir', state, '--json'])
  await cmdServeWorktree(['start', '--loopback', '--state-dir', state, '--no-build', '--json'])
  assert.equal(spawned.baseEnv.NODE_OPTIONS, undefined, 'a later invocation does not retain the override')
  await cmdServeWorktree(['stop', '--loopback', '--state-dir', state, '--json'])
  assert.equal(brokerLookups, 3, 'each valid start checks the injected discovery')
  assert.equal(brokerStarts.length, 0, 'missing broker never starts')
  assert.equal(spawned.env.TLDA_BROKER_PASSWORD, undefined)
  await t.test('available broker is wired and stopped without host discovery or sockets', async () => {
    brokerAvailable = true
    await cmdServeWorktree(['start', '--loopback', '--state-dir', state, '--no-build', '--json'])
    assert.equal(brokerLookups, 4)
    assert.deepEqual(brokerStarts, [{ dir: join(state, branch, 'broker'), worktreeDir: root, binary: '/fixture/nats-server' }])
    assert.equal(spawned.env.TLDA_BROKER_PASSWORD, broker.password)
    assert.equal(readFileSync(join(spawned.env.TLDA_CONFIG_DIR, 'server.yaml'), 'utf8'), broker.serverYaml.join('\n') + '\n')
    assert.equal(JSON.parse(readFileSync(join(state, branch, 'manifest.json'))).brokerPid, broker.pid)
    const stopsBefore = brokerStops.length
    await cmdServeWorktree(['stop', '--loopback', '--state-dir', state, '--json'])
    assert.equal(brokerStops.length, stopsBefore + 1)
    assert.equal(brokerStops.at(-1), join(state, branch, 'broker'))
    assert.equal(existsSync(join(state, branch)), false)
    assert.equal(JSON.parse(readFileSync(join(state, 'leases.json'))).leases.length, 0)
  })
  const rejected = []
  mock.method(globalThis, 'fetch', async url => {
    rejected.push(url)
    return new Response('{}', { status: url.endsWith('/api/projects') ? 201 : 409 })
  })
  assert.equal(await seedScratchProject('http://127.0.0.1:5192', 'rejected'), null)
  assert.equal(rejected.length, 2, 'a refused source edit is not reported seeded or archived')
})
