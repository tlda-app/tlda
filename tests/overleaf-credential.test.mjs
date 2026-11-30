import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { credential } from '../bin/git-credential-overleaf.mjs'
const request = 'protocol=https\nhost=git.overleaf.com\n\n'
const dummy = 'dummy-test-token'
const fetching = { pushAncestor: () => ({ push: false }) }

test('environment route supplies only the matching Overleaf credential', () => {
  const run = () => assert.fail('environment route must not query Keychain')
  assert.equal(credential('get', request, { OVERLEAF_TOKEN: dummy }, run, undefined, fetching), `username=git\npassword=${dummy}\n\n`)
  for (const input of [request.replace('https', 'http'), request.replace('git.overleaf.com', 'other.example'), request + 'username=someone\n']) {
    assert.equal(credential('get', input, { OVERLEAF_TOKEN: dummy }, run, undefined, fetching), '')
  }
  for (const op of ['store', 'erase']) assert.equal(credential(op, request, {}, run), '')
  assert.equal(credential('get', request, { OVERLEAF_TOKEN: 'bad\nvalue' }, run, undefined, fetching), '')
})

test('existing Keychain is queried through its helper without exposing output or storing', () => {
  let calls = 0
  const run = (cmd, args, opts) => {
    calls++
    assert.equal(cmd, 'git')
    assert.deepEqual(args, ['credential-osxkeychain', 'get'])
    assert.equal(opts.input, request.replace('\n\n', '\nusername=git\n\n'))
    assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(opts.timeout, undefined, 'do not cut off pending macOS consent with a helper timeout')
    return { status: 0, stdout: `username=git\npassword=${dummy}\nextra=private\n` }
  }
  assert.equal(credential('get', request, {}, run, undefined, fetching), `username=git\npassword=${dummy}\n\n`)
  assert.equal(calls, 1)
  for (const result of [{ status: 1, stderr: dummy }, { status: 0, stdout: '' }, { status: null, error: new Error(dummy) }]) {
    const messages = []
    assert.equal(credential('get', request, {}, () => result, message => messages.push(message), fetching), '')
    assert.equal(messages.length, 1)
    assert.match(messages[0], /absent from this process/)
    assert.match(messages[0], result.status === 0 ? /returned no matching credential/ : /unavailable, denied, interrupted, or failed/)
    assert.equal(messages[0].includes(dummy), false)
  }
})

test('real Git credential protocol consumes dummy token privately with command-local configuration', () => {
  const helper = new URL('../bin/git-credential-overleaf.mjs', import.meta.url).pathname
  const args = ['-c', 'credential.helper=', '-c', `credential.https://git.overleaf.com.helper=!node ${helper}`, 'credential', 'fill']
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', OVERLEAF_TOKEN: dummy }
  const result = spawnSync('git', args, { input: request, encoding: 'utf8', env })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /username=git\npassword=dummy-test-token/)
  assert.equal(result.stderr, '')
  assert.equal(args.join(' ').includes(dummy), false)
  const wrong = spawnSync('git', args, { input: request.replace('git.overleaf.com', 'other.example'), encoding: 'utf8', env })
  assert.notEqual(wrong.status, 0)
  assert.equal((wrong.stdout + wrong.stderr).includes(dummy), false)
})
