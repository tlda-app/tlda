import assert from 'node:assert/strict'
import test from 'node:test'

import './build-worker.mjs'

// Drives the REAL worker handler in-process: stub process.send/exit, emit a
// build that fails before materialization (no sourceRevision), script the
// parent's RPC answers, and capture the done envelope. This proves the
// producer wiring — the acknowledgment on done comes from the publish RPC's
// actual return — not merely that a consumer reads a hand-made envelope.
async function runFailingBuild({ publishResult, failMethod = null }) {
  const sent = []
  const realSend = process.send
  const realExit = process.exit
  let exitCode = null
  process.send = (msg) => {
    sent.push(msg)
    if (msg?.t === 'rpc') {
      const id = msg.id
      queueMicrotask(() => {
        if (msg.m === 'publishBuildDiagnostics' && publishResult?.throw) {
          process.emit('message', { t: 'rpc-result', id, ok: false, error: publishResult.throw })
        } else if (msg.m === failMethod) {
          process.emit('message', { t: 'rpc-result', id, ok: false, error: 'parent unreachable' })
        } else {
          const result = msg.m === 'publishBuildDiagnostics' ? publishResult?.ok : null
          process.emit('message', { t: 'rpc-result', id, ok: true, result })
        }
      })
    }
  }
  process.exit = (code) => { exitCode = code }
  try {
    const beforeReceipt = process.hrtime.bigint()
    process.emit('message', { t: 'build', name: 'ack-probe' })
    assert.equal(sent[0]?.t, 'build-received', 'the real worker reports receipt before project work')
    assert.ok(BigInt(sent[0].receivedClock) >= beforeReceipt)
    assert.ok(BigInt(sent[0].receivedClock) <= process.hrtime.bigint())
    assert.equal(Number.isFinite(Date.parse(sent[0].receivedAt)), true)
    const deadline = Date.now() + 5000
    let done = null
    while ((!done || exitCode === null) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
      done = sent.find(m => m?.t === 'done')
    }
    assert.ok(done, 'worker must send a done envelope')
    return { done, exitCode }
  } finally {
    if (realSend === undefined) delete process.send
    else process.send = realSend
    process.exit = realExit
  }
}

test('a failed build carries its diagnostics-publication acknowledgment on done', async () => {
  const { done, exitCode } = await runFailingBuild({
    publishResult: { ok: { copied: ['build.log'], wrote: 'build.log', carriedFreeze: null } },
  })
  assert.equal(done.ok, false)
  assert.deepEqual(done.diagnostics, { wrote: 'build.log' })
  assert.equal(exitCode, 1)
})

test('a failed diagnostics publication sends a null acknowledgment', async () => {
  const { done } = await runFailingBuild({ publishResult: { throw: 'server exploded' } })
  assert.equal(done.ok, false)
  assert.equal(done.diagnostics, null)
})

// A later report failure grows the message after publication: the done
// envelope must carry both the grown error and the original acknowledgment,
// so settle can append the new detail to the published log.
test('a later report failure augments the error without losing the acknowledgment', async () => {
  const { done } = await runFailingBuild({
    publishResult: { ok: { copied: ['build.log'], wrote: 'build.log', carriedFreeze: null } },
    failMethod: 'reportBuildFailure',
  })
  assert.equal(done.ok, false)
  assert.match(done.error, /build failure delivery failed: parent unreachable/)
  assert.deepEqual(done.diagnostics, { wrote: 'build.log' })
})
