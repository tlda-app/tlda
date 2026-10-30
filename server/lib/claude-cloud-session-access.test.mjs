import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCloudSessionReader } from './claude-cloud-session-access.mjs'

const native = accessToken => JSON.stringify({ claudeAiOauth: { accessToken, scopes: ['user:sessions:claude_code'] } })

test('native session read uses the configured account and checks the actual returned session', async () => {
  const reader = createCloudSessionReader({ platform: 'linux', read: async file => {
    assert.equal(file, '/accounts/team/.credentials.json'); return native('private-native-token')
  }, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.anthropic.com/v1/code/sessions/session_one')
    assert.equal(options.headers.authorization, 'Bearer private-native-token')
    assert.equal(options.redirect, 'error')
    return new Response(JSON.stringify({ response_shape: { id: 'cse_one', privateContext: 'not returned' } }), { status: 200 })
  } })
  assert.deepEqual(await reader('/accounts/team', 'session_one'), { status: 200, sessionId: 'session_one' })
})

test('native Keychain storage has precedence over a stale credential file', async () => {
  const reader = createCloudSessionReader({ platform: 'darwin', username: 'operator',
    run: async (command, argv, options) => {
      assert.equal(command, 'security')
      assert.deepEqual(argv.slice(0, 4), ['find-generic-password', '-a', 'operator', '-s'])
      assert.match(argv[4], /^Claude Code-credentials-[a-f0-9]{8}$/)
      assert.equal(options.env.CLAUDE_CONFIG_DIR, '/accounts/team')
      assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
      return { stdout: native('keychain-token') }
    }, read: async () => { throw new Error('must not read stale file') },
    fetchImpl: async (_url, options) => { assert.equal(options.headers.authorization, 'Bearer keychain-token'); return new Response(null, { status: 404 }) },
  })
  assert.deepEqual(await reader('/accounts/team', 'session_one'), { status: 404, sessionId: null })
})

test('unavailable Keychain falls back to the native file without logging private errors', async () => {
  const reader = createCloudSessionReader({ platform: 'darwin', run: async () => { throw new Error('private native error') },
    read: async () => native('file-token'), fetchImpl: async () => new Response(null, { status: 404 }) })
  assert.deepEqual(await reader('/accounts/team', 'session_one'), { status: 404, sessionId: null })
})

test('inference-only credentials and malformed private data cannot authorize a request', async () => {
  for (const raw of ['private malformed credential', JSON.stringify({ claudeAiOauth: { accessToken: 'private-token', scopes: ['user:inference'] } })]) {
    const reader = createCloudSessionReader({ platform: 'linux', read: async () => raw,
      fetchImpl: async () => { assert.fail('must not send') } })
    await assert.rejects(reader('/accounts/team', 'session_one'), error => !error.message.includes('private') && /association unchanged/.test(error.message))
  }
})

test('provider errors, invalid success bodies and transport failures supply no ownership proof', async () => {
  for (const response of [new Response('private provider error', { status: 401 }), new Response('bad json'), new Response(JSON.stringify({ response_shape: { id: 'session_different' } }))]) {
    const reader = createCloudSessionReader({ platform: 'linux', read: async () => native('private-token'), fetchImpl: async () => response })
    const result = await reader('/accounts/team', 'session_one')
    assert.notEqual(result.sessionId, 'session_one')
    assert.equal(JSON.stringify(result).includes('private'), false)
  }
  const reader = createCloudSessionReader({ platform: 'linux', read: async () => native('private-token'), fetchImpl: async () => { throw new Error('private request') } })
  await assert.rejects(reader('/accounts/team', 'session_one'), /request did not complete; association unchanged/)
})
