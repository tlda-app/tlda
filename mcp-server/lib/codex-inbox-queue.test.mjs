import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { CODEX_INBOX_DOORBELL, enqueueCodexInboxNotice, findPendingCodexInboxDoorbell, isOrdinaryCodexInboxNotice } from './codex-inbox-queue.mjs'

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

function createCodexQueueDb(dir, filename = 'queue_1.sqlite') {
  const db = new Database(join(dir, filename))
  db.exec(`
    CREATE TABLE queued_items (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      queue_order INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `)
  return db
}

function userInputJson(text) {
  return JSON.stringify({
    UserInput: {
      content: [{ type: 'text', text, text_elements: [] }],
      client_id: '01a23aa0-1822-7f32-9dac-3fa9be59f717',
    },
  })
}

test('skips duplicate codex queue when queue_1.sqlite already holds a pending inbox doorbell for this thread', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-queue-dedup-'))
  const db = createCodexQueueDb(home)
  try {
    const testEnv = { CODEX_THREAD_ID: threadId, CODEX_HOME: home, PATH: '/test/bin' }
    const otherThread = '22222222-3333-4444-8555-666666666666'
    // Different thread's doorbell or a non-doorbell human prompt must NOT suppress enqueue.
    db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
      'q-other-thread', otherThread, userInputJson(CODEX_INBOX_DOORBELL), 1, 1000, 1000,
    )
    db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
      'q-human-prompt', threadId, userInputJson('Please continue with slide 3'), 2, 1001, 1001,
    )
    assert.equal(findPendingCodexInboxDoorbell({ env: testEnv, threadId }), null)

    let calls = 0
    const first = await enqueueCodexInboxNotice({
      env: testEnv,
      run: async () => { calls++; return { stdout: receipt } },
    })
    assert.deepEqual(first, { status: 'accepted', queueId, threadId })
    assert.equal(calls, 1)

    // Simulate Codex persisting the queued doorbell in queue_1.sqlite (unpopped while turn runs).
    db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
      queueId, threadId, userInputJson(CODEX_INBOX_DOORBELL), 3, 1002, 1002,
    )
    const second = await enqueueCodexInboxNotice({
      env: testEnv,
      run: async () => { calls++; return { stdout: receipt } },
    })
    assert.deepEqual(second, { status: 'already-queued', queueId, threadId })
    assert.equal(calls, 1, 'must not spawn codex queue while doorbell is already queued')

    // Once Codex pops the queued doorbell after task_complete, a fresh enqueue is allowed again.
    db.prepare('DELETE FROM queued_items WHERE id = ?').run(queueId)
    const third = await enqueueCodexInboxNotice({
      env: testEnv,
      run: async () => { calls++; return { stdout: receipt } },
    })
    assert.deepEqual(third, { status: 'accepted', queueId, threadId })
    assert.equal(calls, 2)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('prefers the highest-versioned queue_N.sqlite database when multiple exist', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-queue-ver-'))
  const db1 = createCodexQueueDb(home, 'queue_1.sqlite')
  const db2 = createCodexQueueDb(home, 'queue_2.sqlite')
  try {
    db1.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
      'old-id', threadId, userInputJson(CODEX_INBOX_DOORBELL), 1, 1000, 1000,
    )
    // queue_2.sqlite is empty -> should not match stale queue_1.sqlite
    assert.equal(findPendingCodexInboxDoorbell({ env: { CODEX_HOME: home }, threadId }), null)
    db2.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
      'new-id', threadId, userInputJson(CODEX_INBOX_DOORBELL), 1, 2000, 2000,
    )
    assert.deepEqual(findPendingCodexInboxDoorbell({ env: { CODEX_HOME: home }, threadId }), { queueId: 'new-id', threadId })
  } finally {
    db1.close()
    db2.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a command that times out after queuing the doorbell is the queued doorbell, not a failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-queue-timeout-'))
  const db = createCodexQueueDb(home)
  try {
    const testEnv = { CODEX_THREAD_ID: threadId, CODEX_HOME: home, PATH: '/test/bin' }
    let calls = 0
    const result = await enqueueCodexInboxNotice({
      env: testEnv,
      timeoutMs: 10_000,
      run: async () => {
        calls++
        // The native write lands, then execFile kills the slow command at its
        // deadline: the shape of all 28 undelivered Codex notices on 2026-12-04/05.
        db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
          queueId, threadId, userInputJson(CODEX_INBOX_DOORBELL), 1, 1000, 1000,
        )
        throw Object.assign(new Error(`Command failed: codex queue --thread ${threadId} --message ${CODEX_INBOX_DOORBELL}\n`), { killed: true, signal: 'SIGTERM' })
      },
    })
    assert.deepEqual(result, { status: 'queued-unconfirmed-command', queueId, threadId })
    assert.equal(calls, 1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('the Codex queue call gets a 10s deadline', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../fleet-tools.mjs', import.meta.url), 'utf8')
  assert.match(source, /const CODEX_QUEUE_TIMEOUT_MS = 10_000;/)
  assert.match(source, /enqueueCodexInboxNotice\(\{\s*threadId: resolvedThreadId,\s*timeoutMs: CODEX_QUEUE_TIMEOUT_MS,/)
})
