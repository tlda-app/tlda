// While someone is attached to a Codex or agy agent's terminal, a notice waits
// for the composer to be empty, bounded at two minutes; detached, it is
// delivered as before (Skip, 2026-11-11, chat#10379692 and the turn after).
import assert from 'node:assert/strict'
import test from 'node:test'

import { ATTACHED_NOTICE_HOLD_MS, agyComposerEmpty, codexComposerEmpty, waitingForTypist } from './fleet-tools.mjs'

// A real idle Codex's composer and footer, captured with escapes
// (daemon/completed-turn-idle.test.mjs, CODEX_INTERRUPTED_PANE).
const CODEX_EMPTY = [
  '■ Conversation interrupted - use /feedback if something went wrong',
  '',
  '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
  '',
  '  \x1b[38;2;246;226;183mGPT-6-Astra high\x1b[39m · \x1b[38;2;171;223;167m/example/work\x1b[39m · \x1b[38;2;242;205;205mTask\x1b[39m',
].join('\n')
const CODEX_TYPING = CODEX_EMPTY.replace('\x1b[2mAsk Codex to do anything\x1b[0m', 'half a sentence he is still wri')

test('a Codex composer reads empty with only its placeholder, and not with typed text', () => {
  assert.equal(codexComposerEmpty(CODEX_EMPTY), true)
  assert.equal(codexComposerEmpty(CODEX_TYPING), false)
  assert.equal(codexComposerEmpty('no composer here'), null)
})

test('an agy composer reads empty with nothing after its prompt, and not with typed text', () => {
  assert.equal(agyComposerEmpty('transcript\n> \n──────────────'), true)
  assert.equal(agyComposerEmpty('transcript\n> \x1b[2mType a message\x1b[0m\n──────────────'), true)
  assert.equal(agyComposerEmpty('transcript\n> half a sentence\n──────────────'), false)
  assert.equal(agyComposerEmpty('no composer here'), null)
})

function deps({ clients = 1, pane = CODEX_TYPING, now = 1_000_000 } = {}) {
  const lines = []
  return {
    lines,
    opts: {
      sessionName: 'fleet-probe',
      clientCount: async () => { if (clients instanceof Error) throw clients; return clients },
      capture: async () => { if (pane instanceof Error) throw pane; return pane },
      now: () => now,
      log: line => lines.push(line),
    },
  }
}

test('detached, nothing is held', async () => {
  const { opts, lines } = deps({ clients: 0 })
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, {}, opts), false)
  assert.deepEqual(lines, [])
})

test('attached with text in the composer, the notice is held and the hold is said once', async () => {
  const first = deps()
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, {}, first.opts), true)
  assert.match(first.lines[0], /codex notice in fleet-probe: attached and the composer is not empty; holding up to 120s/)
  const later = deps()
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 1_000_000 - 30_000 }, later.opts), true)
  assert.deepEqual(later.lines, [], 'a hold already said is not said again')
})

test('attached, the notice goes once the composer is empty, and says how long it was held', async () => {
  const { opts, lines } = deps({ pane: CODEX_EMPTY })
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 1_000_000 - 12_300 }, opts), false)
  assert.match(lines[0], /held 12\.3s while attached until the composer emptied; delivering now/)
})

test('at the bound the notice goes into a non-empty composer, and the log says so with the wait', async () => {
  const { opts, lines } = deps()
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 1_000_000 - ATTACHED_NOTICE_HOLD_MS }, opts), false)
  assert.match(lines[0], /delivering into a non-empty composer at the bound, after 120\.0s held while attached/)
})

test('a client list or pane that cannot be read delivers as before, saying why', async () => {
  for (const [what, setup, pattern] of [
    ['client list', { clients: new Error('no server running') }, /client list unreadable \(no server running\); delivering now/],
    ['pane', { pane: new Error('capture failed') }, /pane unreadable \(capture failed\); delivering now/],
    ['composer', { pane: 'no composer here' }, /no composer found on the pane; delivering now/],
  ]) {
    const { opts, lines } = deps(setup)
    assert.equal(await waitingForTypist('codex', codexComposerEmpty, {}, opts), false, what)
    assert.match(lines[0], pattern, what)
  }
})

test('detaching during a hold delivers at once and says how long it was held', async () => {
  const { opts, lines } = deps({ clients: 0 })
  assert.equal(await waitingForTypist('agy', agyComposerEmpty, { heldSinceMs: 1_000_000 - 4_000 }, opts), false)
  assert.match(lines[0], /agy notice in fleet-probe: detached after 4\.0s held; delivering now/)
})
