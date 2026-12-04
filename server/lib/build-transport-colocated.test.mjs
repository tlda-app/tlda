import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createRemoteTransport } from './build-transport.mjs'

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1 // OPEN
    this.sent = []
  }
  send(payload) { this.sent.push(JSON.parse(payload)) }
  close() {}
}

function startColocated({ colocated = true, onMessage, onError, onExit } = {}) {
  const stagingRoot = mkdtempSync(join(tmpdir(), 'tlda-colocated-staging-'))
  const sockets = []
  const transport = createRemoteTransport({
    executorUrl: 'ws://127.0.0.1:7711',
    token: 'secret',
    stagingRoot,
    colocated,
    expectedRevision: 'b5704f3c6',
    healthRetryBudgetMs: 0,
    readProject: async () => ({ name: 'course', format: 'qmd' }),
    publishedHead: async () => 'published-revision',
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, protocol: 3, revision: 'b5704f3c6', rsync: { port: 7712, module: 'instances' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    connect: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      setImmediate(() => socket.emit('open'))
      return socket
    },
  })
  const handle = transport.start(
    { name: 'course', kind: 'build', sourceRevision: 'source-revision', acceptSeq: 1 },
    {
      onMessage: onMessage || (() => {}),
      onError: onError || (() => {}),
      onExit: onExit || (() => {}),
    },
  )
  return { handle, sockets, stagingRoot }
}

async function openedJob(sockets) {
  for (let i = 0; i < 100 && sockets.length === 0; i++) await new Promise(r => setTimeout(r, 10))
  for (let i = 0; i < 100 && sockets[0].sent.length === 0; i++) await new Promise(r => setTimeout(r, 10))
  return sockets[0].sent[0]
}

test('a co-located job names a fresh staging path, created by nobody yet', async () => {
  const { sockets, stagingRoot } = startColocated()
  try {
    const frame = await openedJob(sockets)
    assert.equal(frame.t, 'job')
    assert.ok(frame.job.stagePath, 'the job carries the server-named staging')
    assert.ok(frame.job.stagePath.startsWith(stagingRoot), 'under this end staging root')
    assert.equal(existsSync(frame.job.stagePath), false, 'named, not created: the executor clone creates it')
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
})

test('a network job names no staging path', async () => {
  const { sockets, stagingRoot } = startColocated({ colocated: false })
  try {
    const frame = await openedJob(sockets)
    assert.equal(frame.t, 'job')
    assert.ok(!('stagePath' in frame.job))
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
})

test('a staged RPC substitutes the server own path and strips the marker', async () => {
  const received = []
  const { sockets, stagingRoot } = startColocated({ onMessage: message => received.push(message) })
  try {
    const frame = await openedJob(sockets)
    // The executor's clone, simulated: content appears at the per-publish
    // staging both ends derive from the base and the RPC id.
    const publishStagePath = `${frame.job.stagePath}-11`
    mkdirSync(join(publishStagePath, 'output'), { recursive: true })
    writeFileSync(join(publishStagePath, 'output', 'page.html'), '<p>rendered</p>')
    sockets[0].emit('message', Buffer.from(JSON.stringify({
      t: 'rpc', id: 11, m: 'publishBuildInstance',
      a: ['course', 'rev', 1, '/executor/claims/this', []],
      staged: true,
    })))
    for (let i = 0; i < 100 && received.length === 0; i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(received.length, 1)
    // The executor's string is discarded, not validated — same rule as the pull.
    assert.equal(received[0].a[3], publishStagePath)
    assert.ok(!('staged' in received[0]), 'the relay never sees the transport marker')
    assert.ok(!('instance' in received[0]))
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
})

test('a staged RPC for staging that never arrived fails the RPC, not the build', async () => {
  const errors = []
  const received = []
  const { sockets, stagingRoot } = startColocated({
    onMessage: message => received.push(message),
    onError: error => errors.push(error),
  })
  try {
    await openedJob(sockets)
    // No clone: the staging was named but never filled.
    sockets[0].emit('message', Buffer.from(JSON.stringify({
      t: 'rpc', id: 11, m: 'publishBuildInstance',
      a: ['course', 'rev', 1, '/executor/claims/this', []],
      staged: true,
    })))
    for (let i = 0; i < 100 && errors.length === 0; i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(received.length, 0, 'nothing reaches the relay')
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /reported staged.*does not exist/)
    const answer = sockets[0].sent.find(frame => frame.t === 'rpc-result' && frame.id === 11)
    assert.ok(answer, 'the waiting worker is answered')
    assert.equal(answer.ok, false)
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
})

test('every per-publish staging is removed when the build settles', async () => {
  const received = []
  let resolveExit
  const exited = new Promise(resolve => { resolveExit = resolve })
  const started = startColocated({
    onMessage: message => received.push(message),
    onExit: (...args) => resolveExit(args),
  })
  const frame = await openedJob(started.sockets)
  for (const id of [11, 12]) {
    mkdirSync(join(`${frame.job.stagePath}-${id}`, 'output'), { recursive: true })
    started.sockets[0].emit('message', Buffer.from(JSON.stringify({
      t: 'rpc', id, m: 'publishBuildInstance',
      a: ['course', 'rev', 1, '/executor/claims/this', []],
      staged: true,
    })))
  }
  for (let i = 0; i < 100 && received.length < 2; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(received.length, 2)
  assert.equal(existsSync(frame.job.stagePath), false, 'the base itself is never created')
  started.sockets[0].emit('message', Buffer.from(JSON.stringify({ t: 'exit', code: 0, signal: null, output: '' })))
  // onExit fires after the staged trees are removed, so awaiting it first is
  // deterministic rather than a poll.
  await exited
  assert.equal(existsSync(`${frame.job.stagePath}-11`), false)
  assert.equal(existsSync(`${frame.job.stagePath}-12`), false)
  rmSync(started.stagingRoot, { recursive: true, force: true })
})

test('co-located without a staging root refuses at construction', () => {
  assert.throws(
    () => createRemoteTransport({
      executorUrl: 'ws://127.0.0.1:7711',
      token: 'secret',
      colocated: true,
      readProject: async () => ({}),
    }),
    /requires stagingRoot/,
  )
})
