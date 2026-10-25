// Each pooled session runs one engine. Review of the first WebKit change found
// that the process classifier knew only Chrome, so the alien reaper killed a
// valid shared-webkit daemon, and that nothing bound a session to its engine.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { classifyPlaywrightProcessLine, engineForSession } from './pw.mjs'

const daemonDir = '/Users/u/Library/Caches/ms-playwright/daemon/e9044018ee20ff1b'
// The pool Chrome's main process as ps printed it on the Mini (2026-10-25).
const chrome = (session) => `21480 21395 /Users/u/Library/Caches/ms-playwright/chromium-1232/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --disable-field-trial-config --user-data-dir=${daemonDir}/ud-${session}-chrome-for-testing --remote-debugging-pipe`
const chromeHelper = `21490 21480 /Users/u/Library/Caches/ms-playwright/chromium-1232/chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework/Helpers/Google Chrome for Testing Helper (Renderer).app/Contents/MacOS/Google Chrome for Testing Helper (Renderer) --type=renderer --user-data-dir=${daemonDir}/ud-shared-chrome-for-testing`
// WebKit's main process; playwright-cli names its profile ud-<session>-webkit.
const webkit = (session) => `31480 31395 /Users/u/Library/Caches/ms-playwright/webkit-2336/Playwright.app/Contents/MacOS/Playwright --inspector-pipe --user-data-dir=${daemonDir}/ud-${session}-webkit --no-startup-window`

test('sessions are bound to engines: pool slots run Chromium, shared-webkit runs WebKit', () => {
  assert.equal(engineForSession('shared'), 'chromium')
  assert.equal(engineForSession('shared-3'), 'chromium')
  assert.equal(engineForSession('shared-webkit'), 'webkit')
  assert.equal(engineForSession('isolated-x', { isolatedEngine: 'webkit' }), 'webkit')
})

test('the WebKit main process is the shared-webkit session\'s browser', () => {
  const p = classifyPlaywrightProcessLine(webkit('shared-webkit'), 'shared-webkit')
  assert.equal(p?.kind, 'browser')
  assert.equal(p.engine, 'webkit')
  assert.equal(p.sessionEngine, 'webkit')
  assert.equal(p.hash, 'e9044018ee20ff1b')
})

test('the pool Chrome is still its session\'s browser, and its helpers are not', () => {
  const p = classifyPlaywrightProcessLine(chrome('shared-2'), 'shared-2')
  assert.equal(p?.kind, 'browser')
  assert.equal(p.engine, 'chromium')
  assert.equal(p.sessionEngine, 'chromium')
  assert.equal(classifyPlaywrightProcessLine(chromeHelper, 'shared'), null)
})

test('one session never claims another session\'s browser', () => {
  assert.equal(classifyPlaywrightProcessLine(webkit('shared-webkit'), 'shared'), null)
  assert.equal(classifyPlaywrightProcessLine(chrome('shared'), 'shared-webkit'), null)
  assert.equal(classifyPlaywrightProcessLine(chrome('shared-2'), 'shared'), null)
})

test('a browser of the wrong engine in a session is classified as such, so it is never the canonical one', () => {
  const p = classifyPlaywrightProcessLine(chrome('shared-webkit'), 'shared-webkit')
  assert.equal(p?.kind, 'browser')
  assert.notEqual(p.engine, p.sessionEngine)
})

test('pw refuses a session forced onto the other engine', () => {
  const tldaDev = fileURLToPath(new URL('../tlda-dev.mjs', import.meta.url))
  for (const env of [{ TLDA_PW_SESSION: 'shared', TLDA_PW_BROWSER: 'webkit' }, { TLDA_PW_SESSION: 'shared-webkit', TLDA_PW_BROWSER: 'chromium' }]) {
    const r = spawnSync(process.execPath, [tldaDev, 'pw', 'status'], { encoding: 'utf8', env: { ...process.env, ...env } })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /a session never switches engines/)
  }
})
