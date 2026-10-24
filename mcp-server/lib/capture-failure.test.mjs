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
