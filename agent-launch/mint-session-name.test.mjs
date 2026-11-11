import test from 'node:test'
import assert from 'node:assert/strict'
import { mintSessionName } from './identity.mjs'

test('two mints under one friendly name get different tmux sessions', () => {
  // app-pm-opus-retired and app-pm, both minted as "app-pm", shared
  // fleet-app-pm-2: one process read as both awake, and hibernating the
  // retired one killed the live one.
  const a = mintSessionName('app-pm', '6246acc2-4a08-4e99-8c02-ff42cb7f896e')
  const b = mintSessionName('app-pm', '7f69543e-3a89-404a-8642-da0259a2bd26')
  assert.notEqual(a, b)
  assert.equal(b, 'fleet-app-pm-7f69543e')
})

test('a wake derives the session its mint launched in', () => {
  const mintId = '7f69543e-3a89-404a-8642-da0259a2bd26'
  assert.equal(mintSessionName('app-pm', mintId), mintSessionName('app-pm', mintId))
})
