import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createHandoff, rsyncDaemonModuleConfig, rsyncInstanceName } from './build-executor-handoff.mjs'

function instanceTree() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-handoff-test-'))
  const instance = join(root, 'instance', 'project')
  mkdirSync(join(instance, 'output'), { recursive: true })
  writeFileSync(join(instance, 'output', 'page.html'), '<p>rendered</p>')
  symlinkSync('page.html', join(instance, 'output', 'alias.html'))
  return { root, instance }
}

test('a co-located job clones the instance into the server-named staging', async () => {
  const { root, instance } = instanceTree()
  try {
    const sent = []
    const stagePath = join(root, 'staging')
    const { fromWorker: handle } = createHandoff({
      job: { name: 'course', stagePath },
      send: payload => sent.push(payload),
      rsyncParent: join(root, 'module'),
    })
    await handle({ t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'rev', 1, instance, []] }, 'channel')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].staged, true)
    assert.ok(!('instance' in sent[0]), 'no token: the server already knows its own staging path')
    const publishStagePath = `${stagePath}-7`
    assert.equal(readFileSync(join(publishStagePath, 'output', 'page.html'), 'utf8'), '<p>rendered</p>')
    const link = join(publishStagePath, 'output', 'alias.html')
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readlinkSync(link), 'page.html')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a failed clone answers the RPC as a failure, never as staged', async () => {
  const { root, instance } = instanceTree()
  try {
    const sent = []
    const workerReplies = []
    const errors = []
    const originalError = console.error
    console.error = message => errors.push(String(message))
    try {
      const { fromWorker: handle } = createHandoff({
        job: { name: 'course', stagePath: join(root, 'staging') },
        send: payload => sent.push(payload),
        rsyncParent: join(root, 'module'),
        cloneImpl: () => { throw new Error('disk is full') },
      })
      await handle(
        { t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'rev', 1, instance, []] },
        { send: payload => workerReplies.push(payload) },
      )
    } finally {
      console.error = originalError
    }
    assert.equal(sent.length, 0, 'nothing goes to the server socket: the relay drops executor-sent rpc-results')
    assert.equal(workerReplies.length, 1)
    assert.equal(workerReplies[0].t, 'rpc-result')
    assert.equal(workerReplies[0].id, 7)
    assert.equal(workerReplies[0].ok, false)
    assert.match(workerReplies[0].error, /could not stage the build instance: disk is full/)
    assert.equal(errors.length, 1, 'the failure is loud on the executor too')
    assert.match(errors[0], /could not stage the build instance: disk is full/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a network job answers the instance rsync address', async () => {
  const { root } = instanceTree()
  try {
    const module = join(root, 'module')
    const instance = join(module, 'tlda-build-instance-abc', 'course')
    mkdirSync(join(instance, 'output'), { recursive: true })
    writeFileSync(join(instance, 'output', 'page.html'), '<p>rendered</p>')
    const sent = []
    const { fromWorker: handle } = createHandoff({
      job: { name: 'course' },
      send: payload => sent.push(payload),
      rsyncParent: module,
    })
    await handle({ t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'rev', 1, instance, []] }, 'channel')
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].instance, { name: 'tlda-build-instance-abc/course' })
    assert.equal(sent[0].staged, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an instance outside the rsync module fails the RPC, never the address', async () => {
  const { root, instance } = instanceTree()
  try {
    const sent = []
    const workerReplies = []
    const errors = []
    const originalError = console.error
    console.error = message => errors.push(String(message))
    try {
      const { fromWorker: handle } = createHandoff({
        job: { name: 'course' },
        send: payload => sent.push(payload),
        rsyncParent: join(root, 'module'),
      })
      await handle(
        { t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'rev', 1, instance, []] },
        { send: payload => workerReplies.push(payload) },
      )
    } finally {
      console.error = originalError
    }
    assert.equal(sent.length, 0, 'nothing goes to the server socket: the relay drops executor-sent rpc-results')
    assert.equal(workerReplies.length, 1)
    assert.equal(workerReplies[0].t, 'rpc-result')
    assert.equal(workerReplies[0].ok, false)
    assert.match(workerReplies[0].error, /outside the rsync module/)
    assert.equal(errors.length, 1, 'the failure is loud on the executor too')
    assert.match(errors[0], /could not address the build instance/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rsync addresses are module-relative and escape-free', () => {
  assert.equal(rsyncInstanceName('/mod', '/mod/a/b'), 'a/b')
  assert.throws(() => rsyncInstanceName('/mod', '/elsewhere/a'), /outside the rsync module/)
  assert.throws(() => rsyncInstanceName('/mod', '/mod'), /outside the rsync module/)
  assert.throws(() => rsyncInstanceName(null, '/mod/a'), /serves no rsync module/)
})

test('a cache failure does not change the successful publication reply', async () => {
  const { root, instance } = instanceTree()
  try {
    const sent = []
    const replies = []
    const errors = []
    const originalError = console.error
    console.error = message => errors.push(String(message))
    try {
      const { fromWorker: handle, fromServer } = createHandoff({
        job: { name: 'course', stagePath: join(root, 'staging') },
        send: payload => sent.push(payload),
        rsyncParent: join(root, 'module'),
        onCache: () => { throw new Error('cache disk gone') },
      })
      const channel = { send: reply => replies.push(reply) }
      await handle({ t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'rev', 1, instance, []] }, channel)
      assert.deepEqual(errors, [], 'no cache write before the publication decision')
      const reply = { t: 'rpc-result', id: 7, ok: true, result: { published: true } }
      fromServer(reply, channel)
      assert.deepEqual(replies, [reply])
    } finally {
      console.error = originalError
    }
    assert.equal(sent.length, 1)
    assert.equal(sent[0].staged, true)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /could not cache the published tree/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('messages without an instance pass through untouched', async () => {
  const sent = []
  const { fromWorker: handle } = createHandoff({
    job: { name: 'course', stagePath: '/nonexistent' },
    send: payload => sent.push(payload),
    rsyncParent: '/nonexistent-module',
  })
  const report = { t: 'report', m: 'buildOutput', a: ['course', 'a line', 0] }
  await handle(report, 'channel')
  assert.deepEqual(sent, [report])
  const nullInstance = { t: 'rpc', id: 3, m: 'publishBuildDiagnostics', a: ['course', null, 'early failure'] }
  await handle(nullInstance, 'channel')
  assert.deepEqual(sent[1], nullInstance)
})

test('a superseded build after a winner leaves the published cache bytes in place', async () => {
  const { root, instance } = instanceTree()
  try {
    const cache = join(root, 'cache.html')
    writeFileSync(cache, 'previous published page')
    const rejected = join(root, 'rejected', 'project')
    mkdirSync(join(rejected, 'output'), { recursive: true })
    writeFileSync(join(rejected, 'output', 'page.html'), 'superseded page')
    const sent = []
    const replies = []
    const onCache = source => writeFileSync(cache, readFileSync(join(source, 'output', 'page.html')))
    const makeHandoff = stage => createHandoff({
      job: { name: 'course', stagePath: join(root, stage) },
      send: envelope => sent.push(envelope), onCache,
    })
    const winner = makeHandoff('winner-stage')
    const loser = makeHandoff('loser-stage')
    const winnerChannel = { send: reply => {
      // Positive control: success must cache, and must do so before the worker
      // receives the acknowledgment that lets it remove its private instance.
      assert.equal(readFileSync(cache, 'utf8'), '<p>rendered</p>')
      rmSync(instance, { recursive: true, force: true })
      replies.push(reply)
    } }
    const loserChannel = { send: reply => replies.push(reply) }
    await winner.fromWorker({ t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'new', 2, instance, []] }, winnerChannel)
    await loser.fromWorker({ t: 'rpc', id: 7, m: 'publishBuildInstance', a: ['course', 'old', 1, rejected, []] }, loserChannel)
    assert.equal(readFileSync(cache, 'utf8'), 'previous published page')
    assert.equal(sent.length, 2)
    winner.fromServer({ t: 'rpc-result', id: 7, ok: true, result: { published: true } })
    loser.fromServer({ t: 'rpc-result', id: 7, ok: true, result: { published: false, superseded: true } })
    assert.equal(readFileSync(cache, 'utf8'), '<p>rendered</p>')
    assert.equal(replies.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('failed, refused and partial publication replies never write the cache', async () => {
  const { root, instance } = instanceTree()
  try {
    let writes = 0
    const replies = []
    const channel = { send: reply => replies.push(reply) }
    const handoff = createHandoff({
      job: { name: 'course', stagePath: join(root, 'staging') },
      send: () => {}, onCache: () => { writes += 1 },
    })
    const outcomes = [
      { ok: false, error: 'publication failed' },
      { ok: true, result: { published: false, refused: true } },
      { ok: true, result: { published: true }, partial: true },
    ]
    for (const [id, outcome] of outcomes.entries()) {
      await handoff.fromWorker({ t: 'rpc', id, m: 'publishBuildInstance',
        a: ['course', 'revision', 1, instance, [], outcome.partial ? ['source'] : null] }, channel)
      const { partial, ...result } = outcome
      handoff.fromServer({ t: 'rpc-result', id, ...result }, channel)
    }
    assert.equal(writes, 0)
    assert.equal(replies.length, outcomes.length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a failure done envelope keeps its diagnostics acknowledgment across the handoff', async () => {
  const sent = []
  const { fromWorker: handle } = createHandoff({
    job: { name: 'course', stagePath: '/nonexistent' },
    send: payload => sent.push(payload),
    rsyncParent: '/nonexistent-module',
  })
  // The remote worker's done crosses to the server through this handoff; the
  // acknowledgment must arrive intact for settle to honor it.
  const done = {
    t: 'done', ok: false, error: 'render failed',
    errorStack: 'Error: render failed\n at fake',
    diagnostics: { wrote: 'build.log' },
  }
  await handle(done, 'channel')
  assert.deepEqual(sent, [done])
})

test('a root-run rsync module keeps the executor identity for 0700 instance dirs', (t) => {
  t.mock.method(process, 'geteuid', () => 0)
  t.mock.method(process, 'getegid', () => 1002)
  const conf = rsyncDaemonModuleConfig({ module: 'instances', path: '/srv/instances', secretsFile: '/srv/rsyncd.secrets' })
  assert.match(conf, /^\[instances\]$/m)
  assert.match(conf, /^  path = \/srv\/instances$/m)
  // Load-bearing: without these the root-run daemon transfers as nobody and
  // every remote publish fails with change_dir permission-denied (measured
  // on pic-dev 2026-09-29; the suite cannot run a daemon as root, so the
  // lines themselves are the assertion).
  assert.match(conf, /^  uid = 0$/m)
  assert.match(conf, /^  gid = 1002$/m)
  // And the module stays read-only and secret-gated: root reads instance
  // trees back out, nothing more.
  assert.match(conf, /^  read only = yes$/m)
  assert.match(conf, /^  auth users = build$/m)
})

test('an unprivileged rsync module keeps its inherited user and groups', (t) => {
  t.mock.method(process, 'geteuid', () => 1001)
  const conf = rsyncDaemonModuleConfig({ module: 'instances', path: '/srv/instances', secretsFile: '/srv/rsyncd.secrets' })
  assert.doesNotMatch(conf, /^\s*(uid|gid)\s*=/m)
})

test('an async onCache completes before releasing the worker, and still replies on async cache failure', async () => {
  const { root, instance } = instanceTree()
  try {
    const cache = join(root, 'async-cache.html')
    const replies = []
    let releaseCache
    const cacheGate = new Promise((resolve) => { releaseCache = resolve })
    const handoff = createHandoff({
      job: { name: 'course', stagePath: join(root, 'staging') },
      send: () => {},
      onCache: async (source) => {
        await cacheGate
        writeFileSync(cache, readFileSync(join(source, 'output', 'page.html')))
      },
    })
    const workerChannel = {
      send: (reply) => {
        assert.equal(readFileSync(cache, 'utf8'), '<p>rendered</p>')
        rmSync(instance, { recursive: true, force: true })
        replies.push(reply)
      },
    }
    await handoff.fromWorker(
      { t: 'rpc', id: 11, m: 'publishBuildInstance', a: ['course', 'rev', 1, instance, []] },
      workerChannel,
    )
    const pending = handoff.fromServer({ t: 'rpc-result', id: 11, ok: true, result: { published: true } })
    assert.equal(replies.length, 0, 'worker is held until async cache finishes reading the instance')
    releaseCache()
    await pending
    assert.equal(replies.length, 1)

    // Rejected async onCache still forwards the server rpc-result.
    const errors = []
    const originalError = console.error
    console.error = message => errors.push(String(message))
    try {
      const instance2 = join(root, 'instance2', 'project')
      mkdirSync(join(instance2, 'output'), { recursive: true })
      writeFileSync(join(instance2, 'output', 'page.html'), '<p>two</p>')
      const failingHandoff = createHandoff({
        job: { name: 'course', stagePath: join(root, 'staging2') },
        send: () => {},
        onCache: async () => { throw new Error('async clone boom') },
      })
      const replies2 = []
      await failingHandoff.fromWorker(
        { t: 'rpc', id: 12, m: 'publishBuildInstance', a: ['course', 'rev2', 2, instance2, []] },
        { send: reply => replies2.push(reply) },
      )
      await failingHandoff.fromServer({ t: 'rpc-result', id: 12, ok: true, result: { published: true } })
      assert.equal(replies2.length, 1)
      assert.match(errors[0], /could not cache the published tree: async clone boom/)
    } finally {
      console.error = originalError
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cache a published paper reading refresh for the next accepted worker', async () => {
  const { root, instance } = instanceTree()
  try {
    const cached = []
    const handoff = createHandoff({ job: { name: 'paper', project: { documentRoots: [{ path: 'main.tex', format: 'svg' }] }, stagePath: join(root, 'stage') },
      send() {}, onCache: from => cached.push(from) })
    const channel = { send() {} }
    for (const [id, items] of [['source'], ['source', 'output']].entries()) {
      await handoff.fromWorker({ t: 'rpc', id, m: 'publishBuildInstance', a: ['paper', 'revision', 1, instance, [], items] }, channel)
      await handoff.fromServer({ t: 'rpc-result', id, ok: true, result: { published: true } }, channel)
    }
    assert.deepEqual(cached, [instance])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
