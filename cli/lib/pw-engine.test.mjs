// Each pooled session runs one engine. Review of the first WebKit change found
// that the process classifier knew only Chrome, so the alien reaper killed a
// valid shared-webkit daemon, and that nothing bound a session to its engine.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { readFileSync } from 'node:fs'
import { classifyPlaywrightProcessLine, engineForSession, parseSessionListing, sessionUserDataDirDeterministic, browserDaemonPid, planAlienReap, sameProcess, parseProcessTable, staleDaemonVerdict } from './pw.mjs'

const daemonDir = '/Users/u/Library/Caches/ms-playwright/daemon/e9044018ee20ff1b'
// The pool Chrome's main process as ps printed it on the Mini (2026-10-25).
const chrome = (session) => `21480 21395 /Users/u/Library/Caches/ms-playwright/chromium-1232/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --disable-field-trial-config --user-data-dir=${daemonDir}/ud-${session}-chrome-for-testing --remote-debugging-pipe`
const chromeHelper = `21490 21480 /Users/u/Library/Caches/ms-playwright/chromium-1232/chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework/Helpers/Google Chrome for Testing Helper (Renderer).app/Contents/MacOS/Google Chrome for Testing Helper (Renderer) --type=renderer --user-data-dir=${daemonDir}/ud-shared-chrome-for-testing`
const stableChrome = (session, hash = 'e9044018ee20ff1b', pid = 41480, ppid = 41395) => `${pid} ${ppid} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --disable-field-trial-config --user-data-dir=/Users/u/Library/Caches/ms-playwright/daemon/${hash}/ud-${session}-chrome-for-testing --remote-debugging-pipe`
const stableChromeHelper = `41490 41480 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=${daemonDir}/ud-shared-chrome-for-testing`
const personalChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/u/Library/Application Support/Google/Chrome --remote-debugging-pipe'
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

test('installed Google Chrome is recognized only with the managed session profile', () => {
  const p = classifyPlaywrightProcessLine(stableChrome('shared-2'), 'shared-2')
  assert.equal(p?.kind, 'browser')
  assert.equal(p.engine, 'chromium')
  assert.equal(p.sessionEngine, 'chromium')
  assert.equal(p.hash, 'e9044018ee20ff1b')
  assert.equal(classifyPlaywrightProcessLine(stableChrome('shared-2'), 'shared'), null)
  const wrongEngine = classifyPlaywrightProcessLine(stableChrome('shared-webkit'), 'shared-webkit')
  assert.equal(wrongEngine?.engine, 'chromium')
  assert.equal(wrongEngine?.sessionEngine, 'webkit')
  assert.equal(classifyPlaywrightProcessLine(stableChromeHelper, 'shared'), null)
  assert.equal(classifyPlaywrightProcessLine(`1 1 ${personalChrome}`, 'shared'), null)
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
const wkBrowser = { kind: 'browser', pid: 82863, ppid: 82857, hash: HASH, engine: 'webkit', sessionEngine: 'webkit', command: 'Playwright', start: 'Sun Oct 25 06:17:02 2026' }
const wkDaemon = { kind: 'daemon', pid: 82773, ppid: 1, command: 'node cliDaemon.js shared-webkit', start: 'Sun Oct 25 06:17:00 2026' }
const strayDaemon = { kind: 'daemon', pid: 70000, ppid: 1, command: 'node cliDaemon.js shared-webkit (stale)', start: 'Sun Oct 25 05:00:00 2026' }

test('a complete snapshot keeps the WebKit owner through pw_run.sh and kills only the stray', () => {
  const parentOf = new Map([[82773, 1], [82857, 82773], [82863, 82857], [70000, 1]])
  const plan = planAlienReap({ ok: true, procs: [wkBrowser, wkDaemon, strayDaemon], parentOf }, HASH)
  assert.equal(plan.refused, null)
  assert.deepEqual(plan.kill.map(k => k.pid), [70000])
})

test('the reaper keeps installed Chrome only for the canonical workspace and its owning daemon', () => {
  const browser = classifyPlaywrightProcessLine(stableChrome('shared', HASH, 41480, 41395), 'shared')
  const otherWorkspace = classifyPlaywrightProcessLine(stableChrome('shared', 'aaaaaaaaaaaaaaaa', 51480, 51395), 'shared')
  const daemon = { kind: 'daemon', pid: 41395, ppid: 1, command: 'node cliDaemon.js shared' }
  const otherDaemon = { kind: 'daemon', pid: 51395, ppid: 1, command: 'node cliDaemon.js shared --other-workspace' }
  const parentOf = new Map([[41395, 1], [41480, 41395], [51395, 1], [51480, 51395]])
  const plan = planAlienReap({ ok: true, procs: [browser, otherWorkspace, daemon, otherDaemon], parentOf }, HASH)
  assert.equal(plan.keep.pid, 41480)
  assert.deepEqual(plan.kill.map(k => k.pid), [51480, 51395])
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

test('with no canonical browser, a daemon is not killed on that absence alone', () => {
  const plan = planAlienReap({ ok: true, procs: [wkDaemon], parentOf: new Map([[82773, 1]]) }, HASH)
  assert.deepEqual(plan.kill, [])
  assert.deepEqual(plan.unconfirmed.map(d => d.pid), [82773])
})

test('only a validated listing showing the session absent or closed corroborates staleness', () => {
  const ok = stdout => ({ timedOut: false, status: 0, stdout })
  assert.equal(staleDaemonVerdict(ok('### Browsers\n- shared-webkit:\n  - status: closed\n  - browser-type: webkit\n'), 'shared-webkit').stale, true)
  assert.equal(staleDaemonVerdict(ok('### Browsers\n- shared:\n  - status: open\n'), 'shared-webkit').stale, true, 'absent')
  const open = staleDaemonVerdict(ok('### Browsers\n- shared-webkit:\n  - status: open\n  - browser-type: webkit\n'), 'shared-webkit')
  assert.equal(open.stale, false)
  assert.match(open.reason, /lists the session open \(webkit\)/)
})

test('a listing that names the session without a complete entry kills nothing', () => {
  // The reviewer's counterexample (9810451): exit 0, header, the entry line, no trailing newline.
  const verdict = staleDaemonVerdict({ timedOut: false, status: 0, stdout: '### Browsers\n- shared-webkit:' }, 'shared-webkit')
  assert.equal(verdict.stale, false)
  assert.match(verdict.reason, /names "shared-webkit" but not as a complete entry/)
  // Another session's entry is not this session's, in either direction.
  assert.equal(staleDaemonVerdict({ timedOut: false, status: 0, stdout: '### Browsers\n- shared:\n  - status: open\n' }, 'shared-webkit').stale, true)
  assert.equal(staleDaemonVerdict({ timedOut: false, status: 0, stdout: '### Browsers\n- shared-webkit:\n  - status: open\n' }, 'shared').stale, true)
})

test('a timeout, a failed run, malformed output or an unknown status kills nothing', () => {
  const timeout = staleDaemonVerdict({ timedOut: true, status: 124, stdout: '' }, 'shared-webkit')
  assert.deepEqual([timeout.stale, timeout.wedged], [false, true])
  assert.equal(staleDaemonVerdict({ timedOut: false, status: 1, stdout: '### Browsers\n' }, 'shared-webkit').stale, false, 'failed run')
  assert.equal(staleDaemonVerdict({ timedOut: false, status: 0, stdout: 'Error: daemon socket refused' }, 'shared-webkit').stale, false, 'malformed')
  const unknown = staleDaemonVerdict({ timedOut: false, status: 0, stdout: '### Browsers\n- shared-webkit:\n  - status: launching\n' }, 'shared-webkit')
  assert.equal(unknown.stale, false)
  assert.match(unknown.reason, /status "launching"/)
  assert.equal(staleDaemonVerdict({ timedOut: false, status: 0, stdout: '### Browsers\n- shared-webkit:\n  - headed: true\n' }, 'shared-webkit').stale, false, 'missing status')
})

test('a kill goes ahead only when the pid has the snapshot\'s command and start time', () => {
  const target = { pid: 70000, command: strayDaemon.command, start: strayDaemon.start }
  assert.equal(sameProcess(target, { start: target.start, command: target.command }), true)
  // The pid was reused by a process with the same command, started later.
  assert.equal(sameProcess(target, { start: 'Sun Oct 25 06:30:00 2026', command: target.command }), false)
  assert.equal(sameProcess(target, { start: target.start, command: 'something else' }), false)
  assert.equal(sameProcess(target, null), false, 'gone')
  assert.equal(sameProcess({ ...target, start: null }, { start: null, command: target.command }), false, 'no start time, no kill')
})

test('running out of the depth bound is unresolved, so nothing is killed', () => {
  // daemon <- wrapper <- wrapper <- wrapper <- browser: the owner is 4 parents up.
  const deep = { ...wkBrowser, pid: 5, ppid: 4 }
  const parentOf = new Map([[5, 4], [4, 3], [3, 2], [2, 82773], [82773, 1], [70000, 1]])
  const plan = planAlienReap({ ok: true, procs: [deep, wkDaemon, strayDaemon], parentOf }, HASH)
  assert.deepEqual(plan.kill, [])
  assert.match(plan.refused, /no daemon within 3 parents \(chain 5 <- 4 <- 3 <- 2\)/)
})

test('only reaching launchd with no daemon means no owner', () => {
  const orphan = { ...wkBrowser, pid: 9, ppid: 1 }
  const plan = planAlienReap({ ok: true, procs: [orphan, strayDaemon], parentOf: new Map([[9, 1], [70000, 1]]) }, HASH)
  assert.equal(plan.refused, null)
  assert.deepEqual(plan.kill.map(k => k.pid), [70000])
})

test('the planning snapshot carries each process\'s start time', () => {
  const out = [
    '  PID  PPID STARTED                          COMMAND',
    `82773     1 Sun Oct 25 06:17:00 2026     node /x/cliDaemon.js shared-webkit`,
    `82857 82773 Sun Oct 25 06:17:01 2026     bash /c/webkit-2327/pw_run.sh --user-data-dir=/c/daemon/${HASH}/ud-shared-webkit-webkit`,
    `82863 82857 Sun Oct  5 06:17:02 2026     /c/webkit-2327/Playwright.app/Contents/MacOS/Playwright --inspector-pipe --user-data-dir=/c/daemon/${HASH}/ud-shared-webkit-webkit`,
  ].join('\n')
  const table = parseProcessTable(out, 'shared-webkit')
  assert.equal(table.ok, true)
  assert.equal(table.parentOf.get(82863), 82857)
  const browser = table.procs.find(p => p.kind === 'browser')
  assert.equal(browser.start, 'Sun Oct 5 06:17:02 2026')
  assert.equal(parseProcessTable('', 'shared-webkit').ok, false)
})
