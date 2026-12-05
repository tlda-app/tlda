// fly-claude-login.py, end to end against a stand-in for `claude auth login`
// that, like the real one, refuses to run without a terminal, prints a
// sign-in link, and reads the code from its terminal.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const SCRIPT = join(import.meta.dirname, 'fly-claude-login.py')

function run(args, env) {
  return new Promise(resolve => execFile('python3', [SCRIPT, ...args], { env: { ...process.env, ...env }, timeout: 60_000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })))
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fly-login-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const login = join(dir, 'login.py')
  writeFileSync(login, [
    'import sys',
    "if not sys.stdin.isatty(): print('no terminal', flush=True); sys.exit(3)",
    "print('Open this link to sign in: https://claude.ai/oauth/authorize?code=true&state=abc', flush=True)",
    "entered = input('Paste code here if prompted > ').strip()",
    "print('Login successful.' if entered == 'GOOD-CODE' else 'Invalid code.', flush=True)",
    "sys.exit(0 if entered == 'GOOD-CODE' else 1)",
  ].join('\n'))
  return { TLDA_FLY_LOGIN_STATE: join(dir, 'state'), TLDA_FLY_LOGIN_COMMAND: JSON.stringify(['python3', login]) }
}

test('start prints the sign-in link from a login that needs a terminal; code finishes it', async t => {
  const env = fixture(t)
  const started = await run(['start', 'tlda-test'], env)
  assert.equal(started.code, 0, started.stderr)
  assert.equal(started.stdout.trim(), 'https://claude.ai/oauth/authorize?code=true&state=abc')
  const finished = await run(['code', 'GOOD-CODE'], env)
  assert.equal(finished.code, 0, finished.stderr)
  assert.match(finished.stdout, /Login successful\./)
})

test('a wrong code is the login\'s own failure, with its output and exit status', async t => {
  const env = fixture(t)
  assert.equal((await run(['start', 'tlda-test'], env)).code, 0)
  const finished = await run(['code', 'WRONG'], env)
  assert.equal(finished.code, 1)
  assert.match(finished.stdout, /Invalid code\./)
})

test('code without a waiting login says so', async t => {
  const env = fixture(t)
  const result = await run(['code', 'GOOD-CODE'], env)
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /no login is waiting/)
})
