import assert from 'node:assert/strict'
import test from 'node:test'
import { voiceControlStrings } from '../src/panels/tocVoiceState.ts'

// The TOC voice control's label and hover-title are two readings of one state.
// They used to read different sources — the label from intent (intent/muteIntent),
// the title from runtime (micOn) — so the control could claim "Voice on" while
// offering "Unmute your voice", with no room at all. Both now come from this one
// derivation, and a failed join renders the error state the controller promises
// ("Recover into visible TOC error state") instead of reading as never-tried.

const BASE = { intent: false, muteIntent: false, status: 'idle', error: null }

test('idle reads Voice off and offers to join', () => {
  const s = voiceControlStrings(BASE)
  assert.equal(s.label, 'Voice off')
  assert.match(s.title, /Join the live voice room/)
  assert.equal(s.active, false)
  assert.equal(s.failed, false)
})

test('joined and unmuted reads Voice on and offers mute — the two readings agree', () => {
  const s = voiceControlStrings({ ...BASE, intent: true, status: 'connected' })
  assert.equal(s.label, 'Voice on')
  assert.equal(s.title, 'Mute your voice')
  assert.equal(s.active, true)
  assert.equal(s.failed, false)
})

test('joined but muted reads Voice off and offers unmute — the two readings agree', () => {
  const s = voiceControlStrings({ ...BASE, intent: true, muteIntent: true, status: 'connected' })
  assert.equal(s.label, 'Voice off')
  assert.equal(s.title, 'Unmute your voice')
  assert.equal(s.active, false)
  assert.equal(s.failed, false)
})

test('a failed join is a visible error state, not a quiet Voice off', () => {
  const s = voiceControlStrings({ ...BASE, status: 'error', error: 'LiveKit token failed (503)' })
  assert.equal(s.failed, true)
  assert.match(s.title, /failed/)
  assert.match(s.title, /LiveKit token failed \(503\)/)
  assert.match(s.title, /retry/)
})

test('the error state wins over intent — a stale joined flag never paints over a failure', () => {
  const s = voiceControlStrings({ ...BASE, intent: true, status: 'error', error: 'boom' })
  assert.equal(s.failed, true)
  assert.match(s.title, /failed/)
})
