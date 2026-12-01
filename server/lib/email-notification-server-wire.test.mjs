import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const server = readFileSync(join(import.meta.dirname, '..', 'unified-server.mjs'), 'utf8')

test('canonical chat policy branch invokes email with its existing delivery decision', () => {
  const chatStart = server.indexOf("if (type === 'chat')")
  const chatEnd = server.indexOf('// Plan mode approval routing', chatStart)
  const branch = server.slice(chatStart, chatEnd)
  assert.match(branch, /applyEmailPolicyDelivery\(\{ service: emailNotifications, decision: r\.deliveryDecision, eventId, recipientId: r\.to, senderId: from \}\)/)
  assert.match(branch, /reserveSubscriptionBatch\(deliveryDecision\)/)
})

test('authenticated IMAP receiver re-enters the normal canonical chat dispatcher', () => {
  assert.match(server, /startImapReceiver\(emailRuntimeConfig\.inbound, message => emailNotifications\.receive\(\{ \.\.\.message, authenticated: true \}\)\)/)
  const setupStart = server.indexOf('insertInboundChat: async')
  const setupEnd = server.indexOf('}) : null', setupStart)
  assert.match(server.slice(setupStart, setupEnd), /dispatchInternalChat\(/)
  const helperStart = server.indexOf('async function dispatchInternalChat')
  assert.match(server.slice(helperStart, server.indexOf('\n}\n', helperStart)), /dispatchFleetWsMessage\(ws, \{ id, type: 'chat'/)
})

// Behavioral control for the internal-chat deadline: the ACTUAL helper text
// (and its deadline constant) is extracted from the server source and
// executed under a controlled dispatcher and a manual clock. Scope is the
// helper's promise contract only — the chat handler and its dedup state are
// stubbed at the dispatcher boundary and remain untouched by the change;
// their preservation is the handler's own behavior, exercised live elsewhere.
const loadHelper = (dispatchFleetWsMessage) => {
  const constMatch = server.match(/const INTERNAL_CHAT_REPLY_DEADLINE_MS = ([\d_]+)/)
  assert.ok(constMatch, 'deadline constant present in server source')
  const helperStart = server.indexOf('async function dispatchInternalChat')
  assert.ok(helperStart >= 0, 'dispatchInternalChat helper present')
  const helperSrc = server.slice(helperStart, server.indexOf('\n}\n', helperStart) + 3)
  const timers = new Map()
  let timerSeq = 0
  let now = 0
  const sandbox = {
    dispatchFleetWsMessage,
    randomUUID: () => `uuid-${++timerSeq}`,
    setTimeout: (cb, ms) => { const handle = { cb, ms, fireAt: now + ms, cleared: false }; timers.set(handle, handle); return handle },
    clearTimeout: (handle) => { if (handle) handle.cleared = true },
    __timers: timers,
    __deadlineMs: Number(constMatch[1].replaceAll('_', '')),
    // Advance the manual clock, firing only timers whose delay has elapsed.
    __advance: (ms) => {
      now += ms
      for (const t of [...timers.values()].sort((a, b) => a.fireAt - b.fireAt)) {
        if (!t.cleared && t.fireAt <= now) { t.cleared = true; t.cb() }
      }
    },
    __pendingTimers: () => [...timers.values()].filter(t => !t.cleared).length,
    __scheduledDelays: () => [...timers.values()].map(t => t.ms),
  }
  vm.createContext(sandbox)
  vm.runInContext(`const INTERNAL_CHAT_REPLY_DEADLINE_MS = ${sandbox.__deadlineMs}\n${helperSrc}\nthis.__dispatchInternalChat = dispatchInternalChat`, sandbox)
  return sandbox
}

const payload = { from: 'fleet:worker', to: 'fleet:chief', message: 'hello', _tempId: 'temp-1' }

test('internal chat: correlated result resolves and clears the deadline timer', async () => {
  let seenMsg = null
  const h = loadHelper(async (ws, msg) => {
    seenMsg = msg
    ws.send(JSON.stringify({ id: msg.id, result: { ok: true, event_ids: [42] } }))
  })
  const result = await h.__dispatchInternalChat(payload)
  assert.equal(result.ok, true); assert.deepEqual([...result.event_ids], [42])
  assert.equal(seenMsg.type, 'chat')
  assert.equal(seenMsg._tempId, 'temp-1')
  assert.equal(h.__pendingTimers(), 0)
})

test('internal chat: uncorrelated frame is ignored until the correlated one arrives', async () => {
  const h = loadHelper(async (ws, msg) => {
    ws.send(JSON.stringify({ id: 'someone-else', result: { ok: false } }))
    ws.send(JSON.stringify({ id: msg.id, result: { ok: true, event_ids: [7] } }))
  })
  const result = await h.__dispatchInternalChat(payload)
  assert.equal(result.ok, true); assert.deepEqual([...result.event_ids], [7])
  assert.equal(h.__pendingTimers(), 0)
})

test('internal chat: refusal frame rejects with the handler error', async () => {
  const h = loadHelper(async (ws, msg) => {
    ws.send(JSON.stringify({ id: msg.id, error: { message: 'No recipients matched' } }))
  })
  await assert.rejects(h.__dispatchInternalChat(payload), /No recipients matched/)
  assert.equal(h.__pendingTimers(), 0)
})

test('internal chat: dispatcher rejection rejects the caller', async () => {
  const h = loadHelper(async () => { throw new Error('dispatcher exploded') })
  await assert.rejects(h.__dispatchInternalChat(payload), /dispatcher exploded/)
  assert.equal(h.__pendingTimers(), 0)
})

test('internal chat: never-response expires with an unconfirmed-outcome error', async () => {
  const h = loadHelper(async () => { /* never replies */ })
  let settled = false
  const pending = h.__dispatchInternalChat(payload)
  pending.then(() => { settled = true }, () => { settled = true })
  // The scheduled delay must equal the extracted deadline exactly — a
  // mistakenly longer delay would otherwise pass this check unnoticed.
  assert.deepEqual(h.__scheduledDelays(), [h.__deadlineMs])
  const expectation = assert.rejects(pending, (e) => {
    assert.match(e.message, /reply not confirmed within 30000ms/)
    assert.match(e.message, /_tempId=temp-1/)
    assert.match(e.message, /to=fleet:chief/)
    assert.match(e.message, /outcome unconfirmed/)
    assert.match(e.message, /retry with the same _tempId/)
    return true
  })
  h.__advance(h.__deadlineMs - 1)
  await Promise.resolve()
  assert.equal(settled, false)
  h.__advance(1)
  await expectation
  assert.equal(settled, true)
  assert.equal(h.__pendingTimers(), 0)
})

test('internal chat: late success survives expiry and same-temp-ID retry returns the original result', async () => {
  let calls = 0
  let lateSend = null
  const h = loadHelper(async (ws, msg) => {
    calls++
    if (calls === 1) {
      // Wedged insert: captures the frame sender, replies only after expiry.
      lateSend = () => ws.send(JSON.stringify({ id: msg.id, result: { ok: true, event_ids: [99] } }))
      return
    }
    // Retry through the preserved dedup returns the original stored result.
    ws.send(JSON.stringify({ id: msg.id, result: { ok: true, event_ids: [99] } }))
  })
  const first = h.__dispatchInternalChat(payload)
  const expectation = assert.rejects(first, /outcome unconfirmed/)
  h.__advance(h.__deadlineMs)
  await expectation
  lateSend() // late frame after expiry: dropped, no throw, no state corruption
  const retry = await h.__dispatchInternalChat(payload)
  assert.equal(retry.ok, true); assert.deepEqual([...retry.event_ids], [99])
  assert.equal(calls, 2)
  assert.equal(h.__pendingTimers(), 0)
})
