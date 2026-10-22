/**
 * A killed proposal push reports what it actually saw.
 *
 * PROPOSAL_PUSH_TIMEOUT_MS (60 s in production; this test sets
 * TLDA_PROPOSAL_PUSH_TIMEOUT_MS=10000 before loading the module so a forced kill
 * takes ten seconds, not a minute) kills the client with SIGTERM. The kill used
 * to replace every outcome — server never saw the request, server answered
 * slowly with a refusal — with the same `signal=SIGTERM, empty stderr, no
 * code`. Two agents spent hours treating a lineage refusal (WrongHead, proven
 * by a 24s un-bounded push) as a transfer failure.
 *
 * The repair captures push output incrementally and states which was
 * observed: "no server response was seen" or "the server responded and the
 * response was not handled", with the evidence inline. Forced here with real
 * pre-receive hooks: one silent sleeper (no response) and one that prints a
 * remote line then sleeps (responded). A third hook prints WrongHead then
 * sleeps, proving the refusal survives the kill instead of becoming a
 * timeout.
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createDaemonGitExecutor } from './git-executor.mjs'
process.env.TLDA_PROPOSAL_PUSH_TIMEOUT_MS = '10000'
const { createGitProjectSync, describeProposalPushTimeout } = await import('./git-project-sync.mjs')

const execFile = promisify(execFileCb)
const git = (cwd, args, opts = {}) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000, ...opts })
const quiet = { info() {}, warn() {}, error() {} }
const executor = createDaemonGitExecutor()
after(() => executor.close('push timeout controls finished'))

async function checkoutWithRevision() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-push-timeout-'))
  const remote = join(root, 'server.git')
  const dir = join(root, 'work')
  await git(root, ['init', '--bare', '-b', 'main', remote])
  await git(root, ['init', '-b', 'main', dir])
  await git(dir, ['config', 'user.name', 'fixture'])
  await git(dir, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(dir, 'main.tex'), 'paper\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'paper'])
  const revision = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  return { root, remote, dir, revision }
}

function installHook(remote, body) {
  const hook = join(remote, 'hooks', 'pre-receive')
  writeFileSync(hook, `#!/bin/sh\n${body}\n`)
  chmodSync(hook, 0o755)
}

test('describe: no output under incremental capture states no server response was seen', () => {
  const message = describeProposalPushTimeout({
    project: 'paper', revision: `${'a'.repeat(40)}`, proposalRef: 'refs/tlda/proposals/d/m/abc',
    elapsedMs: 10012, timeoutMs: 10000, stdout: '', stderr: '',
    stdoutBytes: 0, stderrBytes: 0, incremental: true,
    firstOutputAtMs: null, lastOutputAtMs: null, truncated: false,
  })
  assert.match(message, /no server response was seen/)
  assert.match(message, /PROPOSAL_PUSH_TIMEOUT_MS=10000ms/)
  assert.match(message, /10012ms/)
  assert.match(message, /paper/)
  assert.match(message, /refs\/tlda\/proposals\/d\/m\/abc/)
  assert.doesNotMatch(message, /check the log|run this|see the/i)
})

test('describe: remote output under incremental capture states the server responded, with output inline', () => {
  const message = describeProposalPushTimeout({
    project: 'paper', revision: `${'b'.repeat(40)}`, proposalRef: 'refs/tlda/proposals/d/m/def',
    elapsedMs: 10015, timeoutMs: 10000, stdout: '', stderr: 'remote: note: warming up\n',
    stdoutBytes: 0, stderrBytes: 24, incremental: true,
    firstOutputAtMs: 120, lastOutputAtMs: 130, truncated: false,
  })
  assert.match(message, /the server responded and the response was not handled/)
  assert.match(message, /remote: note: warming up/)
  assert.match(message, /PROPOSAL_PUSH_TIMEOUT_MS=10000ms/)
})

test('describe: no incremental capture without server output states it could not be determined', () => {
  const message = describeProposalPushTimeout({
    project: 'paper', revision: `${'c'.repeat(40)}`, proposalRef: 'refs/tlda/proposals/d/m/ghi',
    elapsedMs: 10020, timeoutMs: 10000, stdout: '', stderr: '',
    stdoutBytes: 0, stderrBytes: 0, incremental: false,
    firstOutputAtMs: null, lastOutputAtMs: null, truncated: false,
  })
  assert.match(message, /could not determine whether the server responded/)
  assert.match(message, /incremental capture was unavailable/)
})

test('a push that times out with no server output states no server response was seen', async () => {
  const { remote, dir, revision } = await checkoutWithRevision()
  installHook(remote, 'sleep 20\nexit 0')
  const sync = createGitProjectSync({
    sourceDir: dir, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-timeout-silent',
    remote, log: quiet,
    execFileImpl: executor.execFile,
  })
  await assert.rejects(
    () => sync.pushRevision(revision),
    error => {
      assert.match(error.message, /no server response was seen/, `states the observation: ${error.message.slice(0, 400)}`)
      assert.match(error.message, /PROPOSAL_PUSH_TIMEOUT_MS=10000ms/)
      assert.match(error.message, /paper/)
      assert.match(error.message, new RegExp(revision.slice(0, 12)))
      return true
    },
    'silent-hook timeout must report no server response was seen',
  )
})

test('a push that times out after the server answered states the server responded, with output inline', async () => {
  const { remote, dir, revision } = await checkoutWithRevision()
  installHook(remote, 'echo "note: warming up the queue" >&2\nsleep 20\nexit 0')
  const sync = createGitProjectSync({
    sourceDir: dir, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-timeout-chatty',
    remote, log: quiet,
    execFileImpl: executor.execFile,
  })
  await assert.rejects(
    () => sync.pushRevision(revision),
    error => {
      assert.match(error.message, /the server responded and the response was not handled/, `states the observation: ${error.message.slice(0, 500)}`)
      assert.match(error.message, /remote: note: warming up the queue/, 'server output appears inline')
      assert.match(error.message, /PROPOSAL_PUSH_TIMEOUT_MS=10000ms/)
      return true
    },
    'chatty-hook timeout must report the server response with output inline',
  )
})

test('a WrongHead printed before the kill survives as WrongHead, not a timeout', async () => {
  const { remote, dir, revision } = await checkoutWithRevision()
  const head = '3ca4faff3ca4faff3ca4faff3ca4faff3ca4faff'
  installHook(remote, `echo "WrongHead ${head}" >&2\nsleep 20\nexit 1`)
  const sync = createGitProjectSync({
    sourceDir: dir, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-timeout-wronghead',
    remote, log: quiet,
    execFileImpl: executor.execFile,
  })
  const result = await sync.pushRevision(revision, { exact: true })
  assert.equal(result.status, 'WrongHead')
  assert.equal(result.head, head)
})
