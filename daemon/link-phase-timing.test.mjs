import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { parse } from 'espree'

// Component evidence only: no project, Git child, daemon or server is started.
// The alternate root runs these same assertions against the uninstrumented base.
const root = pathToFileURL(`${resolve(process.env.TLDA_PHASE_TIMING_SOURCE_ROOT || new URL('..', import.meta.url).pathname)}/`)
const { createMachineRpc } = await import(new URL('daemon/machine-rpc.mjs', root))
const { createGitSyncManager } = await import(new URL('daemon/git-sync-manager.mjs', root))
const { seedAndConfirmHistory, historySeedPushSpecs } = await import(new URL('daemon/shadow-mirror.mjs', root))
const source = readFileSync(new URL('bin/fleet-daemon.mjs', root), 'utf8')
const declarations = parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true }).body
const functionSource = name => {
  const node = declarations.find(node => node.type === 'FunctionDeclaration' && node.id.name === name)
  assert.ok(node, name)
  return source.slice(...node.range)
}
const head = 'a'.repeat(40)
const prime = 'b'.repeat(40)
const quiet = { info() {}, warn() {}, error() {} }

function capture() {
  const rows = []
  return { rows, log: { ...quiet, info(line) {
    const match = /^\[([^\]]+)\] (.*)$/.exec(line)
    if (match) rows.push({ kind: match[1], ...JSON.parse(match[2]) })
  } } }
}

function assertTiming(rows) {
  for (const row of rows.filter(row => row.phase === 'end')) {
    const start = rows.find(candidate => candidate.phase === 'start' && candidate.kind === row.kind && candidate.requestId === row.requestId && candidate.revision === row.revision)
    assert.ok(start, 'each terminal record has its own start')
    assert.equal(start.startedAt, row.startedAt)
    assert.ok(Number.isFinite(Date.parse(row.startedAt)))
    assert.ok(Number.isFinite(Date.parse(row.endedAt)))
    assert.ok(Number.isFinite(row.durationMs) && row.durationMs >= 0)
    assert.equal(row.loggingFailures, 0)
  }
}

test('ordinary link component distinguishes both pushes, adoption retries and registration with actual wire IDs', async () => {
  const { rows, log } = capture()
  const wire = []
  const calls = []
  const rpc = createMachineRpc({ log, getPid: () => 123, sendMsg(message) {
    wire.push(message)
    queueMicrotask(() => rpc.handleReply(message.type === 'adopt-shadow-history-ref' && wire.length === 1
      ? { id: message.id, error: 'confirmation unavailable' }
      : { id: message.id, result: { ok: true, versions: 0 } }))
    return true
  } })
  const manager = createGitSyncManager({
    bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log,
    execFile: async (_file, args, options) => { calls.push({ args, timeout: options.timeout }); return { stdout: '', stderr: '' } },
  })
  const result = { linked: true }
  const submission = { ok: true, status: 'unchanged' }
  const workBranch = { ok: true }
  const sourceSync = {
    assertCanBindSource() {}, bindingStatus: () => ({ alreadyLinked: false }),
    pushHistorySeed: manager.pushHistorySeed,
    bindSource: () => { calls.push('bind'); return result },
    bindingRecords: () => ({ component: { sourceDir: '/unused' } }),
    sync: async () => {}, standOnWorkBranch: async () => workBranch, submit: async () => submission,
  }
  const shadowMirror = { prepareHistorySeed: async () => ({
    head, repositoryDir: '/unused-filtered', prime: { revision: prime, repositoryDir: '/unused' },
    cleanup: async () => { calls.push('cleanup') },
  }) }
  const link = new Function('sourceSync', 'shadowMirror', 'seedAndConfirmHistory', 'historySeedPushSpecs', 'machineRpc', 'log', `
    const assertLinkNamesThisDaemonsServer = () => {}
    const courseItemLinkRefusal = () => null
    const daemonQuietWindowPrecheck = async () => {}
    const applyProjectWorldOwnership = () => {}
    let serverProjects = []
    ${functionSource('sendMsgWithReply')}
    ${functionSource('rpcLinkProjectSource')}
    return rpcLinkProjectSource
  `)(sourceSync, shadowMirror, seedAndConfirmHistory, historySeedPushSpecs, rpc, log)
  assert.deepEqual(await link({ project: 'component', sourceDir: '/unused', projectMetadata: { name: 'component' }, token: 'one-shot-secret' }), { ...result, submission, workBranch })
  assert.deepEqual(rows.map(row => [row.kind, row.pushKind || row.attempt || '', row.phase]), [
    ['source-link-seed-push', 'filtered', 'start'], ['source-link-seed-push', 'filtered', 'end'],
    ['source-link-seed-push', 'prime', 'start'], ['source-link-seed-push', 'prime', 'end'],
    ['source-link-adoption', 1, 'start'], ['source-link-adoption', 1, 'end'],
    ['source-link-adoption', 2, 'start'], ['source-link-adoption', 2, 'end'],
    ['source-link-binding-registration', '', 'start'], ['source-link-binding-registration', '', 'end'],
  ])
  assert.deepEqual(rows.filter(row => row.phase === 'end').map(row => row.outcome), ['pushed', 'pushed', 'error', 'confirmed', 'confirmed'])
  assert.deepEqual(rows.filter(row => row.requestId && row.phase === 'start').map(row => row.requestId), wire.map(message => message.id))
  assert.deepEqual(wire.map(({ id: _id, ...payload }) => payload), [
    { type: 'adopt-shadow-history-ref', project: 'component', head, ref: rows[0].ref, teaching: {} },
    { type: 'adopt-shadow-history-ref', project: 'component', head, ref: rows[0].ref, teaching: {} },
    { type: 'source-bindings-set', source_bindings: sourceSync.bindingRecords() },
  ])
  assert.deepEqual(calls.filter(call => call.args).map(call => [call.args.at(-1), call.timeout]), [[`${head}:${rows[0].ref}`, 180000], [`${prime}:${rows[2].ref}`, 900000]])
  assert.deepEqual(calls.find(call => call.args?.at(-1) === `${prime}:${rows[2].ref}`).args.slice(0, 3), ['-c', 'pack.threads=1', 'push'])
  assert.deepEqual(calls.slice(-2), ['cleanup', 'bind'])
  assert.ok(rows.filter(row => row.requestId).every(row => row.timeoutMs === 15000))
  assert.ok(rows.filter(row => row.kind === 'source-link-adoption').every(row => row.attempts === 4))
  assert.doesNotMatch(JSON.stringify(rows), /one-shot-secret|Authorization/)
  assertTiming(rows)
})

test('RPC timing preserves refusal, timeout, send failure, closure and original thrown error', async () => {
  const { rows, log } = capture()
  let mode = 'reply'
  const original = new Error('original send failure')
  const rpc = createMachineRpc({ log, sendMsg(message) {
    if (mode === 'throw') throw original
    if (mode === 'send-failure') return false
    if (mode === 'reply') queueMicrotask(() => rpc.handleReply({ id: message.id, result: refusal }))
    return true
  } })
  const refusal = { ok: false, reason: 'refused' }
  const options = { timeoutMs: 5, linkTiming: { kind: 'source-link-adoption', project: 'component', revision: head, ref: 'refs/seed' } }
  assert.equal(await rpc.requestWithReply({ type: 'adopt-shadow-history-ref' }, options), refusal)
  mode = 'timeout'
  await assert.rejects(rpc.requestWithReply({ type: 'adopt-shadow-history-ref' }, options), /timed out.*id=daemon:.*deadlineAtUtc=.*timedOutAtUtc=/)
  mode = 'send-failure'
  await assert.rejects(rpc.requestWithReply({ type: 'adopt-shadow-history-ref' }, options), /websocket is not connected/)
  mode = 'throw'
  await assert.rejects(rpc.requestWithReply({ type: 'adopt-shadow-history-ref' }, options), error => error === original)
  mode = 'pending'
  const closed = rpc.requestWithReply({ type: 'adopt-shadow-history-ref' }, options)
  rpc.clearPending('original close reason')
  await assert.rejects(closed, /original close reason/)
  assert.deepEqual(rows.filter(row => row.phase === 'end').map(row => row.outcome), ['unconfirmed', 'error', 'error', 'error', 'error'])
  assertTiming(rows)
})

test('exhausted adoption logs all four real request identities before the original cleanup and failure', async () => {
  const { rows, log } = capture()
  const wire = []
  let cleaned = 0
  const rpc = createMachineRpc({ log, sendMsg(message) { wire.push(message); return true } })
  await assert.rejects(seedAndConfirmHistory({
    project: 'component', log,
    prepareSeed: async () => ({ head, cleanup: async () => { cleaned++ } }),
    pushSeed: async () => ({ ref: 'refs/seed' }),
    confirmAdoption: ({ head, ref }, attempt) => rpc.requestWithReply(
      { type: 'adopt-shadow-history-ref', project: 'component', head, ref },
      { timeoutMs: 5, linkTiming: { kind: 'source-link-adoption', project: 'component', ...attempt } },
    ),
  }), error => error.message.includes(`id=${wire.at(-1).id} `))
  assert.equal(cleaned, 1)
  assert.equal(wire.length, 4)
  const ends = rows.filter(row => row.phase === 'end')
  assert.deepEqual(ends.map(row => row.requestId), wire.map(message => message.id))
  assert.deepEqual(ends.map(row => row.attempt), [1, 2, 3, 4])
  assert.ok(ends.every(row => row.outcome === 'error' && row.attempts === 4))
  assertTiming(rows)
})

test('absent or throwing timing loggers do not alter RPC or push results/errors; unselected RPCs stay uninstrumented', async () => {
  for (const log of [null, {}, { info() { throw new Error('diagnostic failed') } }]) {
    const result = { ok: true }
    let sent
    const rpc = createMachineRpc({ log, sendMsg(message) { sent = message; return true } })
    const options = { linkTiming: { kind: 'source-link-binding-registration', project: 'component' } }
    const answer = rpc.requestWithReply({ type: 'source-bindings-set' }, options)
    rpc.handleReply({ id: sent.id, result })
    assert.equal(await answer, result)
    const failure = rpc.requestWithReply({ type: 'source-bindings-set' }, options)
    rpc.clearPending('original failure')
    await assert.rejects(failure, /original failure/)
    let fail = false
    const original = new Error('original push failure')
    const manager = createGitSyncManager({
      bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log,
      execFile: async () => { if (fail) throw original; return { stdout: '', stderr: '' } },
    })
    assert.deepEqual(await manager.pushHistorySeed('component', '/unused', head, null, 'one-shot-secret'), { project: 'component', revision: head, ref: `refs/tlda/history-seeds/component/${head}` })
    fail = true
    await assert.rejects(manager.pushHistorySeed('component', '/unused', head, null, 'one-shot-secret'), error => error === original)
  }
  const { rows, log } = capture()
  let sent
  const rpc = createMachineRpc({ log, sendMsg(message) { sent = message; return true } })
  const answer = rpc.requestWithReply({ type: 'unrelated' })
  rpc.handleReply({ id: sent.id, result: 17 })
  assert.equal(await answer, 17)
  assert.deepEqual(rows, [])
})

test('failed push timing redacts URL credentials and retains the original error', async () => {
  const { rows, log } = capture()
  const original = new Error('push https://user:secret@example.test/repo failed')
  const manager = createGitSyncManager({
    bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log,
    execFile: async () => { throw original },
  })
  await assert.rejects(manager.pushHistorySeed('component', '/unused', head, null, 'one-shot-secret'), error => error === original)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].outcome, 'error')
  assert.doesNotMatch(JSON.stringify(rows), /secret/)
  assertTiming(rows)
})

test('a killed prime reports its deadline and child outcome to the caller', async () => {
  const failure = Object.assign(new Error('git push stopped'), { killed: true, signal: 'SIGTERM', code: null })
  const manager = createGitSyncManager({
    bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log: quiet,
    execFile: async () => { throw failure },
  })
  await assert.rejects(manager.pushHistorySeed('component', '/unused', prime, null, 'one-shot-secret', false, 'prime'), error => {
    assert.equal(error, failure)
    assert.match(error.message, /component: prime history seed push failed at .* after \d+ms/)
    assert.match(error.message, /limit 900000ms; killed true; signal SIGTERM; code none/)
    assert.match(error.message, /git push stopped/)
    return true
  })
})

test('a killed seed push continues only after the exact remote ref is read back', async () => {
  const ref = `refs/tlda/history-seeds/component/${prime}`
  const { rows, log } = capture()
  const calls = []
  const manager = createGitSyncManager({
    bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log,
    execFile: async (_file, args, options) => {
      calls.push(args)
      assert.doesNotMatch(args.join(' '), /one-shot-secret/)
      if (args.includes('push')) throw Object.assign(new Error('client deadline'), { killed: true, signal: 'SIGTERM' })
      assert.equal(args[0], 'ls-remote')
      assert.equal(args.at(-1), ref)
      assert.equal(options.timeout, 15000)
      assert.ok(Object.values(options.env).some(value => String(value).startsWith('Authorization: Basic ')))
      return { stdout: `${prime}\t${ref}\n`, stderr: '' }
    },
  })
  assert.deepEqual(await manager.pushHistorySeed('component', '/unused', prime, null, 'one-shot-secret', false, 'prime'), { project: 'component', revision: prime, ref })
  assert.equal(calls.filter(args => args.includes('push')).length, 1, 'the uncertain push is not replayed')
  assert.equal(rows.at(-1).outcome, 'confirmed-after-error')
  assert.match(rows.at(-1).error, /client deadline/)
  assert.doesNotMatch(JSON.stringify(rows), /one-shot-secret|Authorization/)
})

test('absent, different, and unreadable remote seeds keep a killed push failed', async () => {
  const ref = `refs/tlda/history-seeds/component/${prime}`
  for (const readback of ['', `${head}\t${ref}\n`, `${prime}\trefs/other\n`, new Error('readback unavailable')]) {
    const failure = Object.assign(new Error('client deadline'), { killed: true, signal: 'SIGTERM' })
    let pushes = 0
    const manager = createGitSyncManager({
      bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log: quiet,
      execFile: async (_file, args) => {
        if (args.includes('push')) { pushes++; throw failure }
        if (readback instanceof Error) throw readback
        return { stdout: readback, stderr: '' }
      },
    })
    await assert.rejects(manager.pushHistorySeed('component', '/unused', prime, null, 'one-shot-secret', false, 'prime'), error => {
      assert.equal(error, failure)
      assert.match(error.message, /Remote seed confirmation failed:/)
      return true
    })
    assert.equal(pushes, 1)
  }
})

test('a definitive seed push rejection is not replaced by an older remote ref', async () => {
  const calls = []
  const manager = createGitSyncManager({
    bindingsFile: '/unused-component-bindings.json', daemonId: 'component', server: 'https://example.test', log: quiet,
    execFile: async (_file, args) => {
      calls.push(args)
      throw Object.assign(new Error('source operation refused'), { code: 128 })
    },
  })
  await assert.rejects(manager.pushHistorySeed('component', '/unused', prime, null, 'one-shot-secret', false, 'prime'), /source operation refused/)
  assert.equal(calls.length, 1)
})
