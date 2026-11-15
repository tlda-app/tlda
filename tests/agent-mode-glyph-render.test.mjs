// The interaction-mode glyph on the chat nick.
//
// This proves the LOGIC only. The rendered appearance cannot be verified under
// this branch's limits: the authorized push moves the daemon/MCP checkout and
// does not build the frontend, so the glyph is reported as built-and-not-live.
// What is provable here is which glyph a mode maps to, that an unswitched agent
// shows the mint default, and that the markup carries the font-bearing class
// without which the browser draws a box.

import test from 'node:test'
import assert from 'node:assert/strict'
import { MODE_GLYPHS, MODE_LABELS, MODES } from '../shared/agent-mode.mjs'
import { renderChatLine } from '../src/fleet/chat-render.mjs'

function ctxFor(agents) {
  return {
    agentLabel: (id) => String(id || '').replace('fleet:', ''),
    getNickClass: () => 'nick-agent-1',
    getAgents: () => agents,
    getTasks: () => [],
    isHumanId: () => false,
    tldaToken: null,
    renderMarkdown: (text) => String(text ?? ''),
  }
}

function nickHtmlFor(mode) {
  const agents = [{
    id: 'fleet:a1',
    friendly_name: 'a1',
    metadata: { kind: 'claude', ...(mode ? { interactionMode: { mode, revision: 1 } } : {}) },
  }]
  const out = renderChatLine(
    { id: 1, from: 'fleet:a1', text: 'hello', timestamp: new Date().toISOString(), type: 'chat' },
    ctxFor(agents),
  )
  return typeof out === 'string' ? out : String(out?.html ?? JSON.stringify(out))
}

test('the three glyphs are the exact intended codepoints', () => {
  assert.equal(MODE_GLYPHS.talk.codePointAt(0), 0x13001, 'A2, the man with hand to mouth')
  assert.equal(MODE_GLYPHS.write.codePointAt(0), 0x131CB, 'M17, the flowering reed — the "j" sign he picked over the Maat feather')
  assert.equal(MODE_GLYPHS.look.codePointAt(0), 0x13079, 'D4, the eye — the unconfirmed default')
  // Each glyph is a single codepoint, so it cannot be a sequence that degrades
  // into two boxes if the font is missing.
  for (const mode of MODES) assert.equal([...MODE_GLYPHS[mode]].length, 1, `${mode} glyph must be one codepoint`)
})

test('every mode has a glyph and a label, so no mode can render nameless', () => {
  for (const mode of MODES) {
    assert.ok(MODE_GLYPHS[mode], `${mode} has no glyph`)
    assert.ok(MODE_LABELS[mode], `${mode} has no label`)
  }
})

test('the nick carries the mode glyph, its mode, and the font-bearing class', () => {
  for (const mode of MODES) {
    const html = nickHtmlFor(mode)
    assert.match(html, /class="agent-mode-glyph"/, `${mode}: the class carries the hieroglyph font; without it the browser draws a box`)
    assert.ok(html.includes(MODE_GLYPHS[mode]), `${mode}: glyph absent from the rendered nick`)
    assert.match(html, new RegExp(`data-mode="${mode}"`), `${mode}: the mode is not legible in the markup`)
    assert.ok(html.includes(MODE_LABELS[mode]), `${mode}: the label should be the title text`)
  }
})

test('an agent nobody has switched shows the mint default its launch enforces', () => {
  const html = nickHtmlFor(null)
  assert.match(html, /data-mode="write"/)
  assert.ok(html.includes(MODE_GLYPHS.write))
})

test('a human or an unenforced harness carries no mode glyph', () => {
  for (const agent of [
    { id: 'fleet:a1', friendly_name: 'a1', human: true },
    { id: 'fleet:a1', friendly_name: 'a1', metadata: { kind: 'bot' } },
  ]) {
    const out = renderChatLine(
      { id: 1, from: 'fleet:a1', text: 'hello', timestamp: new Date().toISOString(), type: 'chat' },
      ctxFor([agent]),
    )
    const html = typeof out === 'string' ? out : String(out?.html ?? JSON.stringify(out))
    assert.doesNotMatch(html, /agent-mode-glyph/)
  }
})

test('the existing nick content survives beside the glyph', () => {
  // The change adds a glyph; it must not displace the name or the pretty-name
  // glyph that already renders there.
  const html = nickHtmlFor('talk')
  assert.match(html, /agent-nick/, 'the nick element itself is gone')
  assert.ok(html.includes('a1'), 'the agent name is gone from its own nick')
})
