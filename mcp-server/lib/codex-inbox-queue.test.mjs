import test from 'node:test'
import assert from 'node:assert/strict'
import { CODEX_INBOX_DOORBELL, enqueueCodexInboxNotice, isOrdinaryCodexInboxNotice } from './codex-inbox-queue.mjs'

const threadId = '11111111-2222-4333-8444-555555555555'
const queueId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const env = { CODEX_THREAD_ID: threadId, CODEX_HOME: '/tmp/codex-queue-test', PATH: '/test/bin' }
const receipt = `Queued message ${queueId} for thread ${threadId}.\n`

test('only ordinary broker inbox reminders select the native route', () => {
  const notice = `${CODEX_INBOX_DOORBELL} You have a message from a: do something`
  for (const priority of ['normal', 'important', undefined]) {
    assert.equal(isOrdinaryCodexInboxNotice(notice, { fromBroker: true, priority }), true)
  }
  assert.equal(isOrdinaryCodexInboxNotice(notice, { fromBroker: true, priority: 'urgent' }), false)
  assert.equal(isOrdinaryCodexInboxNotice(notice, {}), false)
  assert.equal(isOrdinaryCodexInboxNotice('Stop now', { fromBroker: true }), false)
})

test('the supported command addresses this exact thread/home with only the inbox pointer', async () => {
  const result = await enqueueCodexInboxNotice({ env, timeoutMs: 5_000, run: async (command, args, options) => {
    assert.equal(command, 'codex')
    assert.deepEqual(args, ['queue', '--thread', threadId, '--message', CODEX_INBOX_DOORBELL])
    assert.equal(options.env, env)
    assert.equal(options.timeout, 5_000)
    return { stdout: receipt }
  } })
  assert.deepEqual(result, { status: 'accepted', queueId, threadId })
})

test('missing or ambiguous recipient identity fails before any command', async () => {
  for (const invalid of [
    { ...env, CODEX_THREAD_ID: undefined }, { ...env, CODEX_THREAD_ID: 'friendly-name' },
  ]) {
    let calls = 0
    await assert.rejects(enqueueCodexInboxNotice({ env: invalid, run: async () => { calls++ } }), /nothing was submitted/)
    assert.equal(calls, 0)
  }
})

test('an absent home override preserves the native default and original environment', async () => {
  const nativeEnv = { CODEX_THREAD_ID: threadId, PATH: '/test/bin' }
  const result = await enqueueCodexInboxNotice({ env: nativeEnv, run: async (command, args, options) => {
    assert.equal(options.env, nativeEnv)
    assert.equal(Object.hasOwn(options.env, 'CODEX_HOME'), false)
    assert.deepEqual(args, ['queue', '--thread', threadId, '--message', CODEX_INBOX_DOORBELL])
    return { stdout: receipt }
  } })
  assert.equal(result.status, 'accepted')
  assert.equal(Object.hasOwn(nativeEnv, 'CODEX_HOME'), false)
})

test('explicit home validation remains owned by the native command', async () => {
  const nativeEnv = { ...env, CODEX_HOME: '/missing-codex-test-home' }
  const failure = new Error('CODEX_HOME points to a path that does not exist')
  await assert.rejects(enqueueCodexInboxNotice({ env: nativeEnv, run: async (command, args, options) => {
    assert.equal(options.env, nativeEnv)
    throw failure
  } }), error => error.cause === failure && /acceptance unconfirmed/.test(error.message))
})

test('lost response, nonzero exit and absent executable are not acceptance', async () => {
  for (const code of ['ENOENT', 1, 'ETIMEDOUT']) {
    const failure = Object.assign(new Error('command failed'), { code, stdout: receipt })
    await assert.rejects(enqueueCodexInboxNotice({ env, run: async () => { throw failure } }), error => {
      assert.equal(error.cause, failure)
      assert.match(error.message, /acceptance unconfirmed; broker retry may duplicate/)
      return true
    })
  }
})

test('only a complete same-thread acceptance receipt is accepted', async () => {
  for (const stdout of ['', 'ok', receipt.replace(threadId, queueId), receipt.replace(queueId, 'not-an-id'), `${receipt}unexpected output`]) {
    await assert.rejects(enqueueCodexInboxNotice({ env, run: async () => ({ stdout }) }), /acceptance unconfirmed/)
  }
})
