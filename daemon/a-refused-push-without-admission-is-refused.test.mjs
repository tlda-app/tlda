// A proposal push that fails is confirmed only by the admission callback.
// A git sync manager built without one used to default it to a resolving
// no-op, which the push-failure path read as confirmation: a refused push
// came back `ok: true, SubmittedToBuildQueue`. With no callback the failure
// is reported as the failure it is.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })).stdout
const quiet = { info() {}, warn() {}, error() {} }

async function refusingRemote(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-refused-push-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git'), checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  // Refuses every push, without the WrongHead verdict the daemon handles
  // separately: the case where only admission can say what happened.
  writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "refused by the test server" >&2\nexit 1\n')
  chmodSync(join(remote, 'hooks', 'pre-receive'), 0o755)
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-qm', 'paper'])
  return { root, remote, checkout }
}

function manager(root, remote, extra = {}) {
  const m = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'fixture:test', server: 'http://unused.test',
    remoteUrlFor: () => remote, watch: () => Object.assign(new EventEmitter(), { add() {}, async unwatch() {}, async close() {} }), quietMs: 10, log: quiet, ...extra,
  })
  return m
}

async function submitOutcome(m, project) {
  try {
    return await m.submit(project, { explicitOperation: 'edit' })
  } catch (error) {
    return { threw: String(error?.message || error) }
  }
}

test('a refused push from a manager with no admission callback is reported as refused', async t => {
  const { root, remote, checkout } = await refusingRemote(t)
  const m = manager(root, remote)
  t.after(() => m.closeAll())
  m.bindSource('paper', checkout, { documentRoots: ['paper.md'] })
  const outcome = await submitOutcome(m, 'paper')
  assert.notEqual(outcome?.ok, true, `a refused push must not read as success: ${JSON.stringify(outcome)}`)
  assert.notEqual(outcome?.status, 'SubmittedToBuildQueue', JSON.stringify(outcome))
  assert.match(JSON.stringify(outcome), /no admission confirmation callback is wired/)
  assert.equal((await git(remote, ['for-each-ref', 'refs/tlda/proposals'])).trim(), '', 'nothing reached the server')
})

test('control: an admission callback that confirms the revision still turns a failed push into success', async t => {
  const { root, remote, checkout } = await refusingRemote(t)
  const admitted = []
  const m = manager(root, remote, { onProposalSubmitted: async event => { admitted.push(event.revision) } })
  t.after(() => m.closeAll())
  m.bindSource('paper', checkout, { documentRoots: ['paper.md'] })
  const outcome = await submitOutcome(m, 'paper')
  assert.equal(outcome?.ok, true, JSON.stringify(outcome))
  assert.equal(outcome.status, 'SubmittedToBuildQueue')
  assert.deepEqual(admitted, [outcome.revision], 'the callback was asked about exactly this revision')
})

test('control: an admission callback that cannot confirm leaves the push refused', async t => {
  const { root, remote, checkout } = await refusingRemote(t)
  const m = manager(root, remote, { onProposalSubmitted: async () => { throw new Error('server did not confirm proposal admission') } })
  t.after(() => m.closeAll())
  m.bindSource('paper', checkout, { documentRoots: ['paper.md'] })
  const outcome = await submitOutcome(m, 'paper')
  assert.notEqual(outcome?.ok, true, JSON.stringify(outcome))
  assert.match(JSON.stringify(outcome), /did not confirm proposal admission/)
})
