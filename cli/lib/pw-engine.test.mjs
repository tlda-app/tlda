// Each pooled session runs one engine. Review of the first WebKit change found
// that the process classifier knew only Chrome, so the alien reaper killed a
// valid shared-webkit daemon, and that nothing bound a session to its engine.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { readFileSync } from 'node:fs'
import { classifyPlaywrightProcessLine, engineForSession, parseSessionListing, sessionUserDataDirDeterministic, browserDaemonPid, planAlienReap, sameProcess } from './pw.mjs'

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

// `playwright-cli list` as it printed on the Mini (2026-10-25), plus a WebKit entry.
const listing = `### Browsers
- shared:
  - status: open
  - browser-type: chrome-for-testing
  - user-data-dir: /Users/u/Library/Caches/ms-playwright/daemon/e9044018ee20ff1b/ud-shared-chrome-for-testing
  - headed: true
- shared-webkit:
  - status: closed
  - browser-type: webkit
- shared-2:
  - status: open
  - browser-type: webkit
`

test('the daemon listing gives each session its status and engine', () => {
  assert.deepEqual(parseSessionListing(listing, 'shared'), { status: 'open', browserType: 'chrome-for-testing', engine: 'chromium' })
  assert.deepEqual(parseSessionListing(listing, 'shared-webkit'), { status: 'closed', browserType: 'webkit', engine: 'webkit' })
  assert.equal(parseSessionListing(listing, 'shared-3'), null)
  // shared-2 listed open on WebKit is exactly the reuse ensureOpen refuses.
  assert.notEqual(parseSessionListing(listing, 'shared-2').engine, engineForSession('shared-2'))
})

test('cold open: the profile dir is looked up by session name, never by an options object', () => {
  assert.doesNotThrow(() => sessionUserDataDirDeterministic('shared-webkit', { clobberLive: true }))
  const src = readFileSync(fileURLToPath(new URL('./pw.mjs', import.meta.url)), 'utf8')
  assert.doesNotMatch(src, /sessionUserDataDirDeterministic\(\s*\{/)
})

test('a listing with a missing or unknown browser-type has no engine, so it never matches a session', () => {
  const missing = parseSessionListing('- shared:\n  - status: open\n  - headed: true\n', 'shared')
  assert.deepEqual(missing, { status: 'open', browserType: null, engine: null })
  const unknown = parseSessionListing('- shared:\n  - status: open\n  - browser-type: firefox\n', 'shared')
  assert.deepEqual(unknown, { status: 'open', browserType: 'firefox', engine: null })
  for (const listed of [missing, unknown]) assert.notEqual(listed.engine, engineForSession('shared'))
  for (const type of ['chromium', 'chrome', 'chrome-for-testing', 'chromium-headless-shell']) {
    assert.equal(parseSessionListing(`- shared:\n  - status: open\n  - browser-type: ${type}\n`, 'shared').engine, 'chromium')
  }
})

// The process tree on the Mini (2026-10-25 06:17Z): Playwright launches WebKit
// through pw_run.sh, so the reaper killed the daemon on every verb when it kept
// only a browser's direct parent.
test('the WebKit browser\'s daemon is its grandparent, through pw_run.sh', () => {
  const parentOf = new Map([[82773, 1], [82857, 82773], [82863, 82857]])
  assert.equal(browserDaemonPid({ pid: 82863, ppid: 82857 }, new Set([82773]), parentOf), 82773)
})

test('a Chromium browser\'s daemon is its parent, and an unrelated daemon owns nothing', () => {
  const parentOf = new Map([[21395, 1], [21480, 21395], [90000, 1]])
  assert.equal(browserDaemonPid({ pid: 21480, ppid: 21395 }, new Set([21395]), parentOf), 21395)
  assert.equal(browserDaemonPid({ pid: 21480, ppid: 21395 }, new Set([90000]), parentOf), null)
  assert.equal(browserDaemonPid({ pid: 5, ppid: 1 }, new Set([1]), parentOf), null, 'launchd is never a daemon')
})

// The reaper is fail-safe: it kills only what a complete snapshot attributes.
const HASH = 'e9044018ee20ff1b'
const wkBrowser = { kind: 'browser', pid: 82863, ppid: 82857, hash: HASH, engine: 'webkit', sessionEngine: 'webkit', command: 'Playwright' }
const wkDaemon = { kind: 'daemon', pid: 82773, ppid: 1, command: 'node cliDaemon.js shared-webkit' }
const strayDaemon = { kind: 'daemon', pid: 70000, ppid: 1, command: 'node cliDaemon.js shared-webkit (stale)' }

test('a complete snapshot keeps the WebKit owner through pw_run.sh and kills only the stray', () => {
  const parentOf = new Map([[82773, 1], [82857, 82773], [82863, 82857], [70000, 1]])
  const plan = planAlienReap({ ok: true, procs: [wkBrowser, wkDaemon, strayDaemon], parentOf }, HASH)
  assert.equal(plan.refused, null)
  assert.deepEqual(plan.kill.map(k => k.pid), [70000])
})

test('a missing intermediate ps row kills nothing, and says which row', () => {
  const parentOf = new Map([[82773, 1], [82863, 82857], [70000, 1]]) // pw_run.sh's row is gone
  const plan = planAlienReap({ ok: true, procs: [wkBrowser, wkDaemon, strayDaemon], parentOf }, HASH)
  assert.deepEqual(plan.kill, [])
  assert.match(plan.refused, /daemon is unresolved: no ps row for pid 82857 \(chain 82863 <- 82857\)/)
})

test('a failed or empty ps snapshot kills nothing', () => {
  const plan = planAlienReap({ ok: false, procs: [strayDaemon], parentOf: new Map() }, HASH)
  assert.deepEqual(plan.kill, [])
  assert.equal(plan.refused, 'the ps snapshot failed or was empty')
})

test('with no canonical browser, the session\'s daemons are strays, as before', () => {
  const plan = planAlienReap({ ok: true, procs: [wkDaemon], parentOf: new Map([[82773, 1]]) }, HASH)
  assert.deepEqual(plan.kill.map(k => k.pid), [82773])
})

test('a kill goes ahead only on the same command and start time', () => {
  const id = { start: 'Sun Oct 25 06:17:01 2026', command: 'node cliDaemon.js shared-webkit (stale)' }
  assert.equal(sameProcess(id.command, id, { ...id }), true)
  assert.equal(sameProcess(id.command, id, { ...id, start: 'Sun Oct 25 06:30:00 2026' }), false, 'pid reused')
  assert.equal(sameProcess(id.command, id, { ...id, command: 'something else' }), false)
  assert.equal(sameProcess(id.command, null, id), false, 'gone')
  assert.equal(sameProcess(id.command, { start: null, command: id.command }, { start: null, command: id.command }), false, 'no start time, no kill')
})
