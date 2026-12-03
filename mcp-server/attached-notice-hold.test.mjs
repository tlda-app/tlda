// While someone is attached to a Codex or agy agent's terminal, a notice waits
// for the composer to be empty; detached, it is
// delivered as before (Skip, 2026-11-11, chat#10379692 and the turn after).
import assert from 'node:assert/strict'
import test from 'node:test'

import { agyComposerEmpty, codexComposerEmpty, finishAttachedNotice, waitingForTypist } from './fleet-tools.mjs'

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
  assert.equal(codexComposerEmpty(CODEX_EMPTY.replace('\x1b[2mAsk Codex to do anything\x1b[0m', '\n  DRAFT on the second line')), false)
  assert.equal(codexComposerEmpty(CODEX_EMPTY.replace('\x1b[2mAsk Codex to do anything\x1b[0m', '\n  ? for shortcuts')), false)
  assert.equal(codexComposerEmpty(CODEX_EMPTY.replace('\x1b[2mAsk Codex to do anything\x1b[0m', 'DRAFT\n  ›')), false)
  assert.equal(codexComposerEmpty(CODEX_EMPTY.replace('\x1b[2mAsk Codex to do anything\x1b[0m', '\n  ')), false)
  assert.equal(codexComposerEmpty(`${CODEX_EMPTY}\nEnter to confirm · Esc to cancel`), null)
})

test('an agy composer reads empty with nothing after its prompt, and not with typed text', () => {
  assert.equal(agyComposerEmpty('transcript\n> \n──────────────'), true)
  assert.equal(agyComposerEmpty('transcript\n> \x1b[2mType a message\x1b[0m\n──────────────'), true)
  assert.equal(agyComposerEmpty('transcript\n> half a sentence\n──────────────'), false)
  assert.equal(agyComposerEmpty('no composer here'), null)
  assert.equal(agyComposerEmpty('> DRAFT\n  >\n──────────────'), false)
})

test('human additions before or after the first notice capture are never submitted', async () => {
  const text = '📬 Check your inbox().'
  const pane = body => `> ${body}\n──────────────`
  for (const captures of [[pane(text + ' unfinished')], [pane(text), pane(text + ' unfinished')], [pane(text), pane(text.replace('your', ' your'))], [pane(text), pane(text + '\n  ')]]) {
    const state = { text }
    let enters = 0
    const outcome = await finishAttachedNotice('agy', 'probe', state, { capture: async () => captures.shift(), sendEnter: () => enters++ })
    assert.equal(outcome, 'hold')
    assert.equal(state.seen, true, 'notice was visible even when it included human text')
    assert.equal(enters, 0)
    assert.equal(await finishAttachedNotice('agy', 'probe', state, { capture: async () => pane(''), sendEnter: () => enters++ }), 'retry', 'clearing input without our Enter is not acknowledged as delivery')
  }
})

test('inbox consumption during the final pane check holds the paste without Enter', async () => {
  const state = { text: '📬 Check your inbox().' }
  let captures = 0
  const outcome = await finishAttachedNotice('agy', 'probe', state, {
    capture: async () => { captures++; return `> ${state.text}\n──────────────` },
    wasRead: () => captures === 2,
    sendEnter: () => assert.fail('inbox already drained this publication'),
  })
  assert.equal(outcome, 'hold')
  assert.equal(captures, 2)
})

test('a failed Enter cannot make a subsequent clear count as delivery', async () => {
  const state = { text: '📬 Check your inbox().' }
  await assert.rejects(finishAttachedNotice('agy', 'probe', state, { capture: async () => `> ${state.text}\n──────────────`, sendEnter: () => { throw new Error('Enter timeout') } }), /Enter timeout/)
  assert.equal(state.entered, false)
  assert.equal(await finishAttachedNotice('agy', 'probe', state, { capture: async () => '>\n──────────────' }), 'retry')
})

test('an attempted input that never appeared can be retried after an empty render window', async () => {
  const state = { text: '📬 Check your inbox().' }
  await assert.rejects(finishAttachedNotice('agy', 'probe', state, { capture: async () => '>\n──────────────' }), /never appeared in the empty composer; retrying its input/)
  assert.deepEqual(state, {})
})

test('an agy paste replacement of the same length does not authorize Enter', async () => {
  const state = { text: '📬 Check your inbox().' }
  const captures = [1, 2].map(id => `> [Pasted text #${id} ${[...state.text].length} chars]\n──────────────`)
  let enters = 0
  assert.equal(await finishAttachedNotice('agy', 'probe', state, { capture: async () => captures.shift(), sendEnter: () => enters++ }), 'hold')
  assert.equal(enters, 0)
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
  assert.match(first.lines[0], /codex notice in fleet-probe: attached and the composer is not empty; retaining notice until empty or detached/)
  const later = deps()
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 1_000_000 - 30_000 }, later.opts), true)
  assert.deepEqual(later.lines, [], 'a hold already said is not said again')
})

test('attached, the notice goes once the composer is empty, and says how long it was held', async () => {
  const { opts, lines } = deps({ pane: CODEX_EMPTY })
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 1_000_000 - 12_300 }, opts), false)
  assert.match(lines[0], /held 12\.3s while attached until the composer emptied; delivering now/)
})

test('elapsed time never permits submitting an attached draft', async () => {
  const { opts, lines } = deps()
  assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 1_000_000 - 300_000 }, opts), true)
  assert.deepEqual(lines, [])
})

test('unreadable state retains the notice, then recovers on empty composer or detach', async () => {
  for (const [what, setup, pattern] of [
    ['client list', { clients: new Error('no server running') }, /client list unreadable \(no server running\); retaining notice for retry/],
    ['pane', { pane: new Error('capture failed') }, /pane unreadable \(capture failed\); retaining notice for retry/],
    ['composer', { pane: 'no composer here' }, /no editable composer found on the pane; retaining notice for retry/],
  ]) {
    const { opts, lines } = deps(setup)
    assert.equal(await waitingForTypist('codex', codexComposerEmpty, {}, opts), true, what)
    assert.match(lines[0], pattern, what)
    for (const recovery of [{ clients: 0 }, { pane: CODEX_EMPTY }]) {
      assert.equal(await waitingForTypist('codex', codexComposerEmpty, { heldSinceMs: 990_000 }, deps(recovery).opts), false, `${what}: recovered`)
    }
  }
})

test('detaching during a hold delivers at once and says how long it was held', async () => {
  const { opts, lines } = deps({ clients: 0 })
  assert.equal(await waitingForTypist('agy', agyComposerEmpty, { heldSinceMs: 1_000_000 - 4_000 }, opts), false)
  assert.match(lines[0], /agy notice in fleet-probe: detached after 4\.0s held; delivering now/)
})

for (const harness of ['agy', 'codex']) {
  test(`${harness} finishes an owned wrapped notice when it reflows to the exact original line`, async () => {
    const text = '📬 Check your inbox(). A message from Renée: compare α and β.'
    const wrapped = text.replace('from Renée', 'from\n  Renée')
    const frame = body => harness === 'agy'
      ? `> ${body}\n──────────────`
      : `› ${body}\n\n  GPT-6-Astra high · /example/work`
    const captures = [wrapped, text, '']
    let enters = 0
    const state = { text }
    const result = await finishAttachedNotice(harness, 'probe', state, {
      capture: () => frame(captures.shift()),
      sendEnter: () => { enters++ },
    })
    assert.equal(result, true)
    assert.equal(enters, 1)
  })

  test(`${harness} holds a changed draft after a wrapped notice`, async () => {
    const text = '📬 Check your inbox(). A message from Renée: compare α and β.'
    const rendered = text.replace('from Renée', 'from\n  Renée')
    for (const changed of [text + ' edit', text.replace('α and', 'α  and'), text.replace('α and', 'α\n  and')]) {
      const state = { text, seen: true, rendered }
      const frame = harness === 'agy' ? `> ${changed}\n──────────────` : `› ${changed}\n\n  GPT-6-Astra high · /example/work`
      assert.equal(await finishAttachedNotice(harness, 'probe', state, {
        capture: () => frame, sendEnter: () => assert.fail('edited draft was submitted'),
      }), 'hold')
    }
    const dialog = harness === 'agy' ? `> ${text}\n──────────────` : `› ${text}\n\n  GPT-6-Astra high · /example/work`
    assert.equal(await finishAttachedNotice(harness, 'probe', { text, seen: true, rendered }, {
      capture: () => `${dialog}\nEnter to confirm · Esc to cancel`,
      sendEnter: () => assert.fail('dialog was confirmed'),
    }), 'hold')
  })
}

test('formatTerminalNoticeLine strips trailing backslashes that turn Enter into newline continuation in TUI composers', async () => {
  const { formatTerminalNoticeLine } = await import('./fleet-tools.mjs')
  assert.equal(
    formatTerminalNoticeLine('📬 Check your inbox(). You have a message from skip: what animation, really?\\'),
    '📬 Check your inbox(). You have a message from skip: what animation, really?',
  )
  assert.equal(
    formatTerminalNoticeLine('📬 Check your inbox(). Line one\nLine two \\\\  '),
    '📬 Check your inbox(). Line one · Line two',
  )
  assert.equal(
    formatTerminalNoticeLine('📬 Check your inbox(). Use \\begin{aligned} and \\alpha'),
    '📬 Check your inbox(). Use \\begin{aligned} and \\alpha',
  )
  assert.equal(formatTerminalNoticeLine('   \\\\  '), '')
})
