import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, realpathSync } from 'node:fs'
import { parse } from 'espree'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// Exercise the actual command handlers with controlled RPC outcomes. This is
// component evidence; a served browser remains the proof of usable interaction.
const source = readFileSync(process.env.TLDA_PW_TEST_SOURCE || new URL('./pw.mjs', import.meta.url), 'utf8')
const declarations = parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true }).body
function implementation(name, bindings) {
  const declaration = declarations.map(node => node.declaration || node).find(node => node.id?.name === name)
  assert.ok(declaration, name)
  return new Function(...Object.keys(bindings), `${source.slice(...declaration.range)}; return ${name}`)(...Object.values(bindings))
}

function identity(result) {
  const messages = [], touches = []
  const bindings = {
    SESSION: 'owned-session', listTabs: () => [{ index: 7, current: true }],
    touchMine: value => touches.push(value), pw: () => result,
    tabStamp: () => 'owned-nonce', myTabKey: () => 'owned', myTabNonce: () => 'nonce',
    console: { error: value => messages.push(value) }, process: { stderr: { write: value => messages.push(value) } },
  }
  return { bindings, messages, touches, restamp: implementation('restampAfterGoto', bindings), claim: implementation('claimCurrentWindow', bindings) }
}

test('navigation requires a handler acknowledgement, not an echoed command or zero exit alone', () => {
  assert.equal(identity({ status: 0, stdout: '### Result\n"PWNAME_OK"\n' }).restamp(), 0)
  for (const result of [
    { status: 124, timedOut: true, stdout: '' },
    { status: 0, stdout: "### Ran Playwright code\nreturn 'PWNAME_OK'" },
    { status: 0, stdout: '### Error\nexecution context was destroyed' },
  ]) {
    const run = identity(result)
    assert.equal(run.restamp(), result.status || 1)
    assert.match(run.messages.join('\n'), /navigation completed.*outcome is unconfirmed/)
  }
})

test('an unacknowledged claim creates no ownership record', () => {
  const missing = identity({ status: 0, stdout: "### Ran Playwright code\nreturn 'PWCLAIM_OK'" })
  assert.equal(missing.claim(), false)
  assert.deepEqual(missing.touches, [])
  const accepted = identity({ status: 0, stdout: '### Result\n"PWCLAIM_OK"\n' })
  assert.equal(accepted.claim(), true)
  assert.equal(accepted.touches.length, 1)
})

test('goto and setup return an unconfirmed restamp failure and release the session lock', async () => {
  for (const verb of ['goto', 'setup']) {
    for (const status of [0, 124]) {
      let exited, unlocked = false
      const run = identity({ status, stdout: status === 0 ? '### Result\n"PWNAME_OK"\n' : '' })
      const command = implementation('cmdPw', {
        ...run.bindings, who: () => 'owner', isDisabled: () => false,
        enforceCanonicalSession() {}, BLOCKED_VERBS: new Set(), lockWithWait: () => ({ ok: true }),
        reapAlienSessionProcesses() {}, ensureOpen() {}, selectMyTab: () => 7,
        forward: () => 0, rewriteGoto: value => value, pwSetupUrl: () => 'https://example.test/',
        restampAfterGoto: run.restamp, unlock: () => { unlocked = true },
        process: { exit: code => { exited = code } },
      })
      await command([verb, 'https://example.test/'], '/unused')
      assert.equal(exited, status)
      assert.equal(unlocked, true)
    }
  }
})

test('a selection that never becomes current cannot authorize a forwarded verb', () => {
  const tab = { index: 7, current: false }
  const select = implementation('selectMyTab', {
    touchMine() {}, stableTabs: () => [tab], findMyTab: () => tab, listTabs: () => [tab],
    pw: () => ({ status: 0 }), spawnSync() {}, renewTabLease() {},
  })
  assert.equal(select(), null)
})

test('client timeout leaves the remote outcome unknown and open gets its own budget', () => {
  for (const verb of ['eval', 'open']) {
    const messages = []
    let budget
    const run = implementation('runPlaywrightCli', {
      PW_OPEN_TIMEOUT_MS: 180000, PW_VERB_TIMEOUT_MS: 120000, PW_EXIT_TIMEOUT: 124,
      PW_CWD: '/unused', SESSION: 'owned-session', playwrightCliBin: () => 'client',
      playwrightCliInvocation: (command, args) => ({ command, args }),
      spawnSync: (_command, _args, options) => { budget = options.timeout; return { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' } } },
      reapOrphanedSessionClis: () => 0, console: { error: message => messages.push(message) },
    })
    assert.equal(run(['-s=owned-session', verb]).status, 124)
    assert.equal(budget, verb === 'open' ? 180000 : 120000)
    assert.match(messages.join('\n'), /browser-side result is unconfirmed/)
    assert.doesNotMatch(messages.join('\n'), /daemon is not answering|pw reap/)
  }
})

test('forwarded browser failures fail the command while successful values still pass', () => {
  for (const verb of ['run-code', 'eval', 'goto', 'screenshot']) {
    for (const [result, expected] of [
      [{ status: 0, stdout: '### Error\nError: Owned tab was not selected\n' }, 1],
      [{ status: 0, stdout: '### Result\n{"ok":true}\n' }, 0],
      [{ status: 0, stdout: '### Result\n"returned text mentions ### Error"\n' }, 0],
      [{ status: 124, stdout: '' }, 124],
      [{ status: null, error: new Error('spawn failed') }, 1],
    ]) {
      let invoked
      const stdout = [], stderr = []
      const forward = implementation('forward', {
        pw: args => { invoked = args; return result },
        process: { stdout: { write: value => stdout.push(value) }, stderr: { write: value => stderr.push(value) } },
      })
      assert.equal(forward(verb, ['argument']), expected, `${verb}: ${result.stdout || result.error}`)
      assert.deepEqual(invoked, [verb, 'argument'])
      assert.equal(stdout.join(''), result.stdout || '')
      if (result.error) assert.match(stderr.join(''), /spawn failed/)
    }
  }
})

test('the no-raise patch finds the installed CLI dependency behind a package-manager shim', () => {
  const bin = realpathSync(new URL('../../node_modules/.bin/playwright-cli', import.meta.url))
  const targets = implementation('playwrightPatchTargets', {
    playwrightCliRealPath: () => bin, createRequire, dirname, join, existsSync,
  })()
  const entry = createRequire(import.meta.url).resolve('@playwright/cli/playwright-cli.js')
  const expected = join(dirname(createRequire(entry).resolve('playwright-core/package.json')), 'lib', 'coreBundle.js')
  assert.ok(targets.some(target => realpathSync(target.path) === realpathSync(expected)))
})
