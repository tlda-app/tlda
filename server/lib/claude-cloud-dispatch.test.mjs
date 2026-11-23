import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FleetStore } from './fleet-store.mjs'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { cloudNotice, createClaudeCloudDispatcher } from './claude-cloud-dispatch.mjs'

// The ids a 📬 cloud notice carries, read back for assertions.
const parseCloudNotice = text => {
  const match = /^📬 (.+) ← (.+) · #(\d+)\. Check inbox\(\)\.$/.exec(String(text).trim())
  return match ? { recipientName: match[1], senderName: match[2], eventId: Number(match[3]) } : null
}

const recipientId = 'fleet:collaborator'
const route = { recipientId, mode: 'routine', routineId: 'trig_example', tokenRef: 'COLLABORATOR_ROUTINE_TOKEN' }
const started = { status: 200, body: JSON.stringify({ type: 'routine_fire', claude_code_session_id: 'session_example', claude_code_session_url: 'https://untrusted.example/' }) }

test('compact notice keeps recognizable canonical names and event identity on one bounded line', () => {
  assert.equal(cloudNotice({ recipientId, recipientName: 'skip-cloud', senderId: 'fleet:sender', senderName: 'daemonup', eventId: 123 }), '📬 skip-cloud ← daemonup · #123. Check inbox().')
  const text = cloudNotice({ recipientId, recipientName: '\n\u202e' + 'x'.repeat(100), senderId: 'fleet:sender', eventId: 123 })
  assert.doesNotMatch(text, /[\n\r\u202e]/)
  assert.ok(text.length < 90)
  assert.match(text, /fleet:sender/)
  assert.doesNotMatch(cloudNotice({ recipientName: '\n', recipientId: 'fleet:a\n', senderId: 'fleet:b\n', eventId: 1 }), /[\r\n]/)
})

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'claude-dispatch-'))
  let store = new FleetStore(join(root, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  store.upsertAgent({ id: recipientId, friendly_name: 'collaborator', human: false })
  store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', human: true })
  store.upsertTask({ id: 'task-1', agent: recipientId, status: 'pending', description: 'Existing task', metadata: { keep: true } })
  const event = await store.delegate('fleet:sender', recipientId, 'task-1', 'Read the current task', { keep: 'metadata' })
  return { eventId: event.id, get store() { return store }, restart() { store.close(); store = new FleetStore(join(root, 'fleet.db'), { taskDoc: false }); return store } }
}

test('fresh routine dispatch is claimed durably before I/O and deduplicated across restart', async t => {
  const f = await setup(t)
  let calls = 0
  const fireRoutine = async request => {
    calls++
    assert.equal((await f.store.getEventById(f.eventId)).metadata.hosted_dispatch[recipientId].state, 'dispatching')
    assert.equal(request.url, 'https://api.anthropic.com/v1/claude_code/routines/trig_example/fire')
    assert.equal(request.headers['anthropic-version'], '2023-06-01')
    assert.equal(request.tokenRef, route.tokenRef)
    const body = JSON.parse(request.body)
    assert.deepEqual(Object.keys(body), ['text'])
    assert.equal(parseCloudNotice(body.text).eventId, f.eventId)
    return started
  }
  let adapter = createClaudeCloudDispatcher({ bindings: [route], fleetStore: f.store, fireRoutine })
  const [a, b] = await Promise.all([adapter.notify(recipientId, f.eventId), adapter.notify(recipientId, f.eventId)])
  assert.equal(calls, 1)
  assert.equal(a.state, 'started')
  assert.equal(a.executionVerified, false)
  assert.equal(a.sessionUrl, 'https://claude.ai/code/session_example')
  assert.equal(b.duplicate, true)
  assert.equal(await f.store.isUnreadPending(f.eventId, recipientId), true, 'provider receipt does not read the mail')
  assert.equal((await f.store.getEventById(f.eventId)).metadata.keep, 'metadata')
  adapter = createClaudeCloudDispatcher({ bindings: [route], fleetStore: f.restart(), fireRoutine })
  assert.equal((await adapter.notify(recipientId, f.eventId)).duplicate, true)
  assert.equal(calls, 1)
})

test('uncertain or crashed dispatch never automatically fires again', async t => {
  for (const failure of ['timeout', 'malformed', 'server-error', 'crash']) {
    await t.test(failure, async sub => {
      const f = await setup(sub)
      let calls = 0
      const fireRoutine = async () => { calls++; if (failure === 'timeout') throw new Error('private credential'); return failure === 'malformed' ? { status: 200, body: '{' } : { status: 503, body: '{}' } }
      if (failure === 'crash') {
        const interrupted = createClaudeCloudDispatcher({ bindings: [route], fleetStore: {
          getEventById: id => f.store.getEventById(id),
          getAgent: id => f.store.getAgent(id),
          claimHostedDispatch: args => f.store.claimHostedDispatch(args),
          finishHostedDispatch: () => { throw new Error('Process stopped before receipt persistence') },
        }, fireRoutine: async () => { calls++; return started } })
        await assert.rejects(interrupted.notify(recipientId, f.eventId), /Process stopped/)
        const restored = createClaudeCloudDispatcher({ bindings: [route], fleetStore: f.restart(), fireRoutine })
        assert.equal((await restored.notify(recipientId, f.eventId)).state, 'unknown')
        assert.equal(calls, 1)
      } else {
        const adapter = createClaudeCloudDispatcher({ bindings: [route], fleetStore: f.store, fireRoutine })
        const first = await adapter.notify(recipientId, f.eventId)
        assert.equal(first.state, 'unknown')
        assert.doesNotMatch(JSON.stringify(first), /private credential/)
        await adapter.notify(recipientId, f.eventId)
        assert.equal(calls, 1)
      }
    })
  }
})

test('CLI continuation uses the isolated account and stdin, and proves queue acceptance only', async t => {
  const f = await setup(t)
  const cli = { recipientId, mode: 'cli', sessionId: 'session_existing', accountContext: 'collaborator-account' }
  const adapter = createClaudeCloudDispatcher({ bindings: [cli], fleetStore: f.store, queueCli: async request => {
    assert.equal(request.accountContext, cli.accountContext)
    assert.deepEqual(request.argv, ['-p', '--cloud', 'session_existing', '--output-format', 'json'])
    assert.equal(parseCloudNotice(request.stdin).recipientName, 'collaborator')
    assert.equal(parseCloudNotice(request.stdin).senderName, 'sender')
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, session_id: cli.sessionId, url: 'https://untrusted.example/' }) }
  } })
  const result = await adapter.notify(recipientId, f.eventId)
  assert.equal(result.state, 'queued')
  assert.equal(result.executionVerified, false)
  assert.equal((await f.store.getTask('task-1')).status, 'pending', 'queueing does not claim execution of the task')
  const task = await f.store.checkpointHostedTask({ recipientId, taskId: 'task-1', eventId: f.eventId, dispatchId: result.id, checkpoint: 'Source recovered' })
  assert.equal(task.status, 'working')
  assert.equal(task.metadata.keep, true)
  f.restart()
  assert.equal((await f.store.getTask('task-1')).metadata.hosted_work.checkpoint, 'Source recovered')
  const finished = await f.store.checkpointHostedTask({ recipientId, taskId: 'task-1', eventId: f.eventId, dispatchId: result.id, checkpoint: 'Answer sent through canonical reply', result: 'Concrete result' })
  assert.equal(finished.metadata.hosted_work.result, 'Concrete result')
  assert.equal(finished.status, 'working', 'a stored result does not silently close the task')
  assert.equal((await f.store.getEventById((await f.store.getEventsForTask('task-1')).at(-1).id)).metadata.hosted_work.result, 'Concrete result')
})

test('wrong recipients and task owners cannot claim or checkpoint another collaborator work', async t => {
  const f = await setup(t)
  assert.throws(() => f.store.claimHostedDispatch({ recipientId: 'fleet:other', eventId: f.eventId, routeKey: 'other', mode: 'routine' }), /addressee/)
  const adapter = createClaudeCloudDispatcher({ bindings: [route], fleetStore: f.store, fireRoutine: async () => started })
  const result = await adapter.notify(recipientId, f.eventId)
  assert.throws(() => f.store.checkpointHostedTask({ recipientId: 'fleet:other', taskId: 'task-1', eventId: f.eventId, dispatchId: result.id, checkpoint: 'Wrong owner' }), /owned/)
  assert.throws(() => f.store.checkpointHostedTask({ recipientId, taskId: 'task-1', eventId: f.eventId, dispatchId: 'wrong', checkpoint: 'Wrong run' }), /accepted dispatch/)
  assert.equal((await f.store.getTask('task-1')).status, 'pending')
})

test('routine rate refusal is explicit and not an immediate automatic retry', async t => {
  const f = await setup(t)
  let calls = 0
  const adapter = createClaudeCloudDispatcher({ bindings: [route], fleetStore: f.store, fireRoutine: async () => { calls++; return { status: 429, retryAfter: '3600', body: '{}' } } })
  const result = await adapter.notify(recipientId, f.eventId)
  assert.equal(result.state, 'refused')
  assert.equal(result.retryAfter, '3600')
  await adapter.notify(recipientId, f.eventId)
  assert.equal(calls, 1)
})

test('worker boundary exposes dispatch claims and checkpoints without main-thread SQLite', async t => {
  const f = await setup(t)
  const client = new FleetStoreClient(f.store.dbPath, { taskDoc: false })
  await client.ready()
  try {
    const adapter = createClaudeCloudDispatcher({ bindings: [route], fleetStore: client, fireRoutine: async () => started })
    const dispatch = await adapter.notify(recipientId, f.eventId)
    const task = await client.checkpointHostedTask({ recipientId, taskId: 'task-1', eventId: f.eventId, dispatchId: dispatch.id, checkpoint: 'Runtime read the canonical task' })
    assert.equal(task.metadata.hosted_work.dispatchId, dispatch.id)
    assert.equal((await adapter.notify(recipientId, f.eventId)).duplicate, true)
  } finally { await client.close() }
})

test('CLI refusal and wrong-session responses are distinguished from queue acceptance', async t => {
  for (const ok of [false, true]) await t.test(String(ok), async sub => {
    const f = await setup(sub)
    const adapter = createClaudeCloudDispatcher({ bindings: [{ recipientId, mode: 'cli', sessionId: 'session_existing', accountContext: 'account' }], fleetStore: f.store,
      queueCli: async () => ({ exitCode: 1, stdout: JSON.stringify({ ok, session_id: ok ? 'session_other' : 'session_existing', error: 'archived' }) }) })
    assert.equal((await adapter.notify(recipientId, f.eventId)).state, ok ? 'unknown' : 'refused')
  })
})

test('CLI refusals retain safe session and exit facts without private provider text or retries', async t => {
  for (const [error, expected] of [
    ['Unable to get organization UUID', 'organization identifier could not be obtained'],
    [{ message: 'OAuth token lacks a scope this endpoint accepts' }, 'provider reported insufficient credential scope'],
    ['cloud session session_existing is archived and cannot accept new messages', 'CLI reported that the session is archived'],
    ['Session session_existing not found', 'CLI reported that the session was not found'],
    ['Session not found: session_existing', 'CLI reported that the session was not found'],
    ['Session expired. Please run /login to sign in again.', 'CLI reported an expired sign-in'],
    ['Cloud sessions need a claude.ai sign-in. Run `claude auth login` (or /login in a local session), then try again.', 'CLI reported that this account context has no claude.ai sign-in'],
    ["Couldn't verify your organization's policy for cloud sessions. Check your network connection and try again.", 'unclassified provider refusal'],
    ['Cloud session expired.', 'unclassified provider refusal'],
    ['Unable to determine whether session is archived: upstream service unavailable', 'unclassified provider refusal'],
    ['Session session_other not found', 'unclassified provider refusal'],
    ['private submitted context', 'unclassified provider refusal'],
    [{ unexpected: 'private submitted context' }, 'unclassified provider refusal'],
  ]) await t.test(expected, async sub => {
    const f = await setup(sub)
    let calls = 0
    const adapter = createClaudeCloudDispatcher({
      bindings: [{ recipientId, mode: 'cli', sessionId: 'session_existing', accountContext: 'account' }], fleetStore: f.store,
      queueCli: async () => { calls++; return { exitCode: 1,
        stdout: JSON.stringify({ ok: false, session_id: 'session_existing', error }), stderr: 'private credential' } },
    })
    const result = await adapter.notify(recipientId, f.eventId)
    assert.equal(result.state, 'refused')
    assert.equal(result.sessionId, 'session_existing')
    assert.equal(result.exitCode, 1)
    assert.equal(result.reason, `Claude CLI refused session_existing (exit 1): ${expected}`)
    assert.equal(result.executionVerified, false)
    assert.ok(result.updatedAt)
    assert.doesNotMatch(JSON.stringify(result), /private|OAuth|\/login/)
    assert.equal(await f.store.isUnreadPending(f.eventId, recipientId), true)
    assert.equal((await adapter.notify(recipientId, f.eventId)).duplicate, true)
    assert.equal(calls, 1)
  })
})

test('one owner can share an account context, but a cloud session belongs to one binding', () => {
  const bindings = [recipientId, 'fleet:other'].map((id, i) => ({ recipientId: id, mode: 'cli', sessionId: `session_existing${i}`, accountContext: 'same-account' }))
  assert.doesNotThrow(() => createClaudeCloudDispatcher({ bindings, queueCli() {} }))
  assert.throws(() => createClaudeCloudDispatcher({ bindings: bindings.map(b => ({ ...b, sessionId: 'session_existing' })), queueCli() {} }), /session belongs to one binding/)
  assert.throws(() => createClaudeCloudDispatcher({ bindings: bindings.map((b, i) => ({ ...b, sessionId: i ? 'cse_existing' : 'session_existing' })), queueCli() {} }), /session belongs to one binding/)
})
