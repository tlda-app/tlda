import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { createDaemonGitExecutor } from '../daemon/git-executor.mjs'

// Exercise the real dispatch function without starting a second daemon or its
// watchers. Broker transport reports any rejection from this function as a
// handling failure; a planned executor close must not reject this notification.
const source = readFileSync(new URL('./fleet-daemon.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('fleet-daemon.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'handleServerMessage')
assert.ok(declaration)
const makeHandler = (headChanged, handleReply = () => false) => new Function('sourceSync', 'machineRpc',
  `return ${declaration.getText(ast)}`)({ headChanged }, { handleReply })

test('head-change notifications interrupted by a planned Git executor close do not reject', async () => {
  const executor = createDaemonGitExecutor()
  await executor.close('SIGTERM')
  let calls = 0
  const handler = makeHandler(async () => {
    calls++
    return executor.execFile('git', ['rev-parse', 'HEAD'])
  })
  for (const type of ['head-changed', 'HeadChanged']) {
    await assert.doesNotReject(handler({ type, project: 'lesson', revision: 'revision' }))
  }
  assert.equal(calls, 2, 'the notification reached source sync, rather than being dropped before dispatch')
})

test('ordinary Git errors and failed or exited executors still reject for the broker to log', async () => {
  for (const error of [
    new Error('fatal: not a git repository'),
    Object.assign(new Error('worker failed'), { code: 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE', reason: 'failed' }),
    Object.assign(new Error('worker exited'), { code: 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE', reason: 'exited' }),
    Object.assign(new Error('a different closed resource'), { code: 'OTHER_ERROR', reason: 'closed' }),
  ]) {
    const handler = makeHandler(async () => { throw error })
    await assert.rejects(handler({ type: 'head-changed', project: 'lesson' }), actual => actual === error)
  }
})

test('successful head changes retain their project and revision arguments', async () => {
  const calls = []
  const handler = makeHandler(async (...args) => { calls.push(args) })
  await handler({ type: 'head-changed', project: 'lesson', revision: 'current' })
  await handler({ type: 'HeadChanged', project: 'chapter', sourceRevision: 'older-wire-field' })
  assert.deepEqual(calls, [['lesson', 'current'], ['chapter', 'older-wire-field']])
})

test('closed-executor errors outside the head-change branch are not suppressed', async () => {
  const error = Object.assign(new Error('closed'), { code: 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE', reason: 'closed' })
  const handler = makeHandler(async () => {}, () => { throw error })
  await assert.rejects(handler({ type: 'rpc-reply' }), actual => actual === error)
})
