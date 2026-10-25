import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createMachineRpc } from './machine-rpc.mjs'

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

test('a same-id re-send while the first is still running joins it, with persistence on', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-rpc-inflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sent = []
  const gate = deferred()
  let executions = 0
  const rpc = createMachineRpc({ sendMsg: message => sent.push(message), executionDbPath: join(dir, 'executions.sqlite') })
  rpc.register({
    wake: async () => {
      executions++
      await gate.promise
      return { ok: true }
    },
  })
  // The server's launch attempt ends at 60s and re-sends under the same id
  // while a slow wake is still running.
  const request = { type: 'rpc', id: 'wake-1', op: 'wake', agent_id: 'fleet:x' }
  const first = rpc.handleRpc(request)
  await new Promise(resolve => setImmediate(resolve))
  const resend = rpc.handleRpc(request)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [], 'the re-send must not be answered before the execution settles')
  gate.resolve()
  await Promise.all([first, resend])
  assert.equal(executions, 1)
  assert.deepEqual(sent.map(reply => [reply.id, reply.result, reply.reason]), [
    ['wake-1', { ok: true }, undefined],
    ['wake-1', { ok: true }, undefined],
  ])
})
