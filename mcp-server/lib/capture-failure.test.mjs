import test from 'node:test'
import assert from 'node:assert/strict'
import { captureFailureMessage } from './capture-failure.mjs'

test('a capture crash reports the error, not the Node version banner', () => {
  const stderr = [
    "file:///x/cli/lib/document-view-capture.mjs:227",
    "  const browser = await chromium.launch({ headless: true })",
    "                  ^",
    "",
    "browserType.launch: Executable doesn't exist at /Users/r/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell",
    "    at async main (file:///x/cli/lib/document-view-capture.mjs:227:19)",
    "",
    "Node.js v22.23.2",
  ].join('\n')
  const message = captureFailureMessage(1, stderr)
  assert.match(message, /Executable doesn't exist/)
  assert.doesNotMatch(message, /^capture exited 1: Node\.js/)
})

test("a capture's own failed: line wins", () => {
  assert.equal(captureFailureMessage(1, 'noise\n[deck-capture] failed: deck fetch failed: 404\n'), 'capture exited 1: deck fetch failed: 404')
})

test('empty stderr still says the exit code', () => {
  assert.equal(captureFailureMessage(2, ''), 'capture exited 2')
})

test('a killed capture carries the last observed driver step and process outcome', () => {
  const stderr = [
    '[deck-capture] progress: {"stage":"clone-origin","slide":10,"frame":3}',
    '[deck-capture] progress: {"observedAt":"2026-11-12T00:53:44Z","stage":"screenshot","slide":10,"frame":3,"capturedStates":10}',
    '[deck-capture] failed: page.evaluate: Target page, context or browser has been closed',
  ].join('\n')
  const message = captureFailureMessage(null, stderr, { signal: 'SIGTERM', elapsedMs: 600014 })
  assert.match(message, /terminated by SIGTERM after 600014ms/)
  assert.match(message, /Target page, context or browser has been closed/)
  assert.match(message, /last driver observation:.*2026-11-12T00:53:44Z.*"stage":"screenshot".*"slide":10.*"frame":3.*"capturedStates":10/)
  assert.doesNotMatch(message, /clone-origin|exited null/)
})

test('driver progress does not masquerade as the failure reason', () => {
  assert.equal(captureFailureMessage(null, '[deck-capture] progress: {"stage":"browser-launch"}', { signal: 'SIGTERM' }),
    'capture terminated by SIGTERM; last driver observation: {"stage":"browser-launch"}')
})
