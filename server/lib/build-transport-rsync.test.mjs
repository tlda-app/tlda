import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  assertSafeRsyncName,
  createRemoteTransport,
  parseRsyncFileList,
  runRsync,
  transferScopeLine,
} from './build-transport.mjs'

function haveRsync() {
  try { execFileSync('sh', ['-c', 'command -v rsync'], { stdio: 'ignore' }); return true } catch { return false }
}
const HAS_RSYNC = haveRsync()
const NEED_RSYNC = { skip: !HAS_RSYNC }

// A real rsync daemon over a module dir, on an ephemeral loopback port. The
// port comes from a closed probe socket — the standard test race, small and
// retried by the readiness poll below rather than asserted once.
async function startDaemon(moduleDir, { user = 'build', password = 'secret' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-rsync-daemon-'))
  const secrets = join(root, 'secrets')
  const conf = join(root, 'rsyncd.conf')
  writeFileSync(secrets, `${user}:${password}\n`, { mode: 0o600 })
  writeFileSync(conf, [
    '[testmod]',
    `  path = ${moduleDir}`,
    '  read only = yes',
    '  list = no',
    `  auth users = ${user}`,
    `  secrets file = ${secrets}`,
    '  hosts allow = *',
    '',
  ].join('\n'))
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: found } = probe.address()
      probe.close(() => resolve(found))
    })
  })
  const child = spawn('rsync', ['--daemon', '--no-detach', `--config=${conf}`, `--port=${port}`, '--address=127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const errors = []
  child.stderr?.on('data', chunk => errors.push(String(chunk)))
  // Readiness, not sleep: the daemon answers TCP when it serves.
  const deadline = Date.now() + 10_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`rsync daemon would not start: ${errors.join('').trim()}`)
    const open = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1')
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('error', () => resolve(false))
    })
    if (open) break
    if (Date.now() > deadline) throw new Error(`rsync daemon never answered on ${port}: ${errors.join('').trim()}`)
    await new Promise(r => setTimeout(r, 50))
  }
  return {
    port,
    stop: async () => {
      child.kill('SIGTERM')
      await new Promise(r => setTimeout(r, 100))
      try { child.kill('SIGKILL') } catch { /* already exited */ }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('rsync addresses accept module-relative paths and refuse escapes', () => {
  assert.equal(assertSafeRsyncName('a/b'), 'a/b')
  assert.equal(assertSafeRsyncName('tlda-build-instance-abc/course'), 'tlda-build-instance-abc/course')
  for (const bad of ['', '.', '/abs', '../escape', 'a/../../escape', 'a/..', null, undefined, 42]) {
    assert.throws(() => assertSafeRsyncName(bad), /rsync address/, JSON.stringify(bad))
  }
})

test('the rsync file list drops directories and blanks', () => {
  assert.deepEqual(parseRsyncFileList('output/\noutput/page.html\n\nbuild.log\n'), ['output/page.html', 'build.log'])
  assert.deepEqual(parseRsyncFileList(''), [])
  assert.deepEqual(parseRsyncFileList(null), [])
})

test('the scope line is the staged build own render scope, or an honest miss', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-scope-test-'))
  try {
    writeFileSync(join(root, 'build.log'), '[qmd] booting\n[qmd] render scope: changed=["a.qmd"] incremental=["a.qmd"]\n[qmd] done\n')
    assert.equal(transferScopeLine(root), 'render scope: changed=["a.qmd"] incremental=["a.qmd"]')
    assert.match(transferScopeLine(join(root, 'missing')), /scope unknown/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runRsync pulls content-form with symlinks intact', NEED_RSYNC, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const staging = mkdtempSync(join(tmpdir(), 'tlda-rsync-stage-'))
  const { symlinkSync } = await import('node:fs')
  const instance = join(module, 'inst1', 'course')
  mkdirSync(join(instance, 'output'), { recursive: true })
  writeFileSync(join(instance, 'output', 'page.html'), '<p>rendered</p>')
  symlinkSync('page.html', join(instance, 'output', 'alias.html'))
  const daemon = await startDaemon(module)
  try {
    const shipped = await runRsync({
      host: '127.0.0.1', port: daemon.port, module: 'testmod',
      name: 'inst1/course', directory: staging, seedFrom: null, password: 'secret',
    })
    // Content form: the staging mirrors the instance, nothing nested.
    assert.equal(readFileSync(join(staging, 'output', 'page.html'), 'utf8'), '<p>rendered</p>')
    assert.equal(existsSync(join(staging, 'inst1')), false)
    const link = join(staging, 'output', 'alias.html')
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readlinkSync(link), 'page.html')
    assert.ok(shipped.includes('output/page.html'), `shipped list names the file: ${JSON.stringify(shipped)}`)
  } finally {
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(staging, { recursive: true, force: true })
  }
})

test('a second pull against the first ships only what changed', NEED_RSYNC, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const first = mkdtempSync(join(tmpdir(), 'tlda-rsync-first-'))
  const second = mkdtempSync(join(tmpdir(), 'tlda-rsync-second-'))
  const daemon = await startDaemon(module)
  try {
    const v1 = join(module, 'v1', 'course')
    mkdirSync(join(v1, 'output'), { recursive: true })
    writeFileSync(join(v1, 'output', 'page.html'), '<p>one</p>')
    writeFileSync(join(v1, 'output', 'other.html'), '<p>untouched</p>')
    await runRsync({
      host: '127.0.0.1', port: daemon.port, module: 'testmod',
      name: 'v1/course', directory: first, seedFrom: null, password: 'secret',
    })
    // The "next build": one file changed, one identical, under a new address.
    const v2 = join(module, 'v2', 'course')
    mkdirSync(join(v2, 'output'), { recursive: true })
    writeFileSync(join(v2, 'output', 'page.html'), '<p>TWO</p>')
    writeFileSync(join(v2, 'output', 'other.html'), '<p>untouched</p>')
    const shipped = await runRsync({
      host: '127.0.0.1', port: daemon.port, module: 'testmod',
      name: 'v2/course', directory: second, seedFrom: first, password: 'secret',
    })
    assert.deepEqual(shipped, ['output/page.html'])
    assert.equal(readFileSync(join(second, 'output', 'page.html'), 'utf8'), '<p>TWO</p>')
    // Unchanged files arrive as hard links to the basis — no bytes crossed.
    assert.equal(statSync(join(second, 'output', 'other.html')).ino, statSync(join(first, 'output', 'other.html')).ino)
  } finally {
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test('files the new instance dropped are deleted from the seeding', NEED_RSYNC, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const first = mkdtempSync(join(tmpdir(), 'tlda-rsync-first-'))
  const second = mkdtempSync(join(tmpdir(), 'tlda-rsync-second-'))
  const daemon = await startDaemon(module)
  try {
    const v1 = join(module, 'v1', 'course')
    mkdirSync(join(v1, 'output'), { recursive: true })
    writeFileSync(join(v1, 'output', 'page.html'), '<p>one</p>')
    writeFileSync(join(v1, 'output', 'gone.html'), '<p>doomed</p>')
    await runRsync({
      host: '127.0.0.1', port: daemon.port, module: 'testmod',
      name: 'v1/course', directory: first, seedFrom: null, password: 'secret',
    })
    const v2 = join(module, 'v2', 'course')
    mkdirSync(join(v2, 'output'), { recursive: true })
    writeFileSync(join(v2, 'output', 'page.html'), '<p>one</p>')
    await runRsync({
      host: '127.0.0.1', port: daemon.port, module: 'testmod',
      name: 'v2/course', directory: second, seedFrom: first, password: 'secret',
    })
    assert.equal(existsSync(join(second, 'output', 'gone.html')), false)
    assert.equal(readFileSync(join(second, 'output', 'page.html'), 'utf8'), '<p>one</p>')
  } finally {
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test('a vanished seed warns and transfers whole rather than failing', NEED_RSYNC, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const staging = mkdtempSync(join(tmpdir(), 'tlda-rsync-stage-'))
  const daemon = await startDaemon(module)
  try {
    const instance = join(module, 'inst1', 'course')
    mkdirSync(join(instance, 'output'), { recursive: true })
    writeFileSync(join(instance, 'output', 'page.html'), '<p>rendered</p>')
    const warnings = []
    const originalWarn = console.warn
    console.warn = (...args) => { warnings.push(args.join(' ')) }
    let shipped
    try {
      shipped = await runRsync({
        host: '127.0.0.1', port: daemon.port, module: 'testmod',
        name: 'inst1/course', directory: staging,
        seedFrom: join(module, 'no-such-basis'), password: 'secret',
      })
    } finally {
      console.warn = originalWarn
    }
    assert.deepEqual(shipped, ['output/page.html'])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /transferring whole/)
  } finally {
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(staging, { recursive: true, force: true })
  }
})

test('a wrong secret fails with rsync own reason, not a hang', NEED_RSYNC, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const staging = mkdtempSync(join(tmpdir(), 'tlda-rsync-stage-'))
  mkdirSync(join(module, 'inst1', 'course', 'output'), { recursive: true })
  const daemon = await startDaemon(module)
  try {
    await assert.rejects(
      runRsync({
        host: '127.0.0.1', port: daemon.port, module: 'testmod',
        name: 'inst1/course', directory: staging, seedFrom: null, password: 'wrong',
      }),
      /auth|password|denied/i,
    )
  } finally {
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(staging, { recursive: true, force: true })
  }
})

test('a missing instance fails with rsync own reason', NEED_RSYNC, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const staging = mkdtempSync(join(tmpdir(), 'tlda-rsync-stage-'))
  const daemon = await startDaemon(module)
  try {
    await assert.rejects(
      runRsync({
        host: '127.0.0.1', port: daemon.port, module: 'testmod',
        name: 'nope/course', directory: staging, seedFrom: null, password: 'secret',
      }),
      /nope/,
    )
  } finally {
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(staging, { recursive: true, force: true })
  }
})

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1
    this.sent = []
  }
  send(payload) { this.sent.push(JSON.parse(payload)) }
  close() {}
}

// The whole network path through the transport: health endpoint, fake socket,
// real daemon. Two sequential builds of one project; the second must delta.
test('the transport pulls over rsync and deltas the second build', { ...NEED_RSYNC, timeout: 60_000 }, async () => {
  const module = mkdtempSync(join(tmpdir(), 'tlda-rsync-mod-'))
  const stagingRoot = mkdtempSync(join(tmpdir(), 'tlda-rsync-transport-'))
  const daemon = await startDaemon(module)
  const lines = []
  const originalLog = console.log
  console.log = (...args) => { lines.push(args.join(' ')) }
  try {
    const v1 = join(module, 'v1', 'course')
    mkdirSync(join(v1, 'output'), { recursive: true })
    writeFileSync(join(v1, 'output', 'page.html'), '<p>one</p>')
    writeFileSync(join(v1, 'output', 'other.html'), '<p>untouched</p>')
    writeFileSync(join(v1, 'build.log'), '[qmd] render scope: changed=["a.qmd"] incremental=["a.qmd"]\n')

    const transportSockets = []
    const transport = createRemoteTransport({
      executorUrl: 'ws://127.0.0.1:7711',
      token: 'secret',
      stagingRoot,
      expectedRevision: 'b5704f3c6',
      healthRetryBudgetMs: 0,
      readProject: async () => ({ name: 'course', format: 'qmd' }),
      publishedHead: async () => null,
      fetchImpl: async () => new Response(JSON.stringify({
        ok: true, protocol: 3, revision: 'b5704f3c6', rsync: { port: daemon.port, module: 'testmod' },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      connect: () => {
        const socket = new FakeSocket()
        setImmediate(() => socket.emit('open'))
        transportSockets.push(socket)
        return socket
      },
    })

    async function oneBuild(name, exitCode = 0) {
      const received = []
      const socketsBefore = transportSockets.length
      const exited = new Promise(resolve => {
        transport.start(
          { name: 'course', kind: 'build', sourceRevision: `${name}-rev`, acceptSeq: 1 },
          { onMessage: m => received.push(m), onError: () => {}, onExit: (...a) => resolve(a) },
        )
      })
      // This build's own socket, not the previous build's: the factory is
      // shared across builds (that is what the snapshot basis is proving).
      for (let i = 0; i < 200 && transportSockets.length <= socketsBefore; i++) await new Promise(r => setTimeout(r, 10))
      assert.equal(transportSockets.length, socketsBefore + 1, 'the build connected')
      const socket = transportSockets[transportSockets.length - 1]
      for (let i = 0; i < 200 && socket.sent.length === 0; i++) await new Promise(r => setTimeout(r, 10))
      socket.emit('message', Buffer.from(JSON.stringify({
        t: 'rpc', id: 1, m: 'publishBuildInstance',
        a: ['course', `${name}-rev`, 1, '/executor/instance', []],
        instance: { name },
      })))
      for (let i = 0; i < 400 && received.length === 0; i++) await new Promise(r => setTimeout(r, 10))
      assert.equal(received.length, 1, 'the relay receives the localized publish')
      socket.emit('message', Buffer.from(JSON.stringify({ t: 'exit', code: exitCode, signal: null, output: '' })))
      await exited
      return received[0]
    }

    const first = await oneBuild('v1/course')
    assert.match(first.a[3], /tlda-remote-instance-/)
    assert.equal(readFileSync(join(first.a[3], 'output', 'page.html'), 'utf8'), '<p>one</p>')

    const v2 = join(module, 'v2', 'course')
    mkdirSync(join(v2, 'output'), { recursive: true })
    writeFileSync(join(v2, 'output', 'page.html'), '<p>TWO</p>')
    writeFileSync(join(v2, 'output', 'other.html'), '<p>untouched</p>')
    writeFileSync(join(v2, 'build.log'), '[qmd] render scope: changed=["a.qmd"] incremental=["a.qmd"]\n')
    const second = await oneBuild('v2/course')
    assert.equal(readFileSync(join(second.a[3], 'output', 'page.html'), 'utf8'), '<p>TWO</p>')

    const reports = lines.filter(line => line.includes('rsync shipped'))
    assert.equal(reports.length, 2)
    assert.match(reports[0], /rsync shipped 3 files/)
    assert.match(reports[0], /render scope: changed=\["a\.qmd"\]/)
    // The delta: one changed page re-crossed; the untouched page, the
    // identical build log, and the directory linked from the basis.
    assert.match(reports[1], /rsync shipped 1 files/)
    assert.match(reports[1], /output\/page\.html/)
  } finally {
    console.log = originalLog
    await daemon.stop()
    rmSync(module, { recursive: true, force: true })
    rmSync(stagingRoot, { recursive: true, force: true })
  }
})
