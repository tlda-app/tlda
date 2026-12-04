import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listProposalRefs, proposalRef, validateProposalUpdates } from './git-proposals.mjs'

// A client that times out and resends is the ordinary case, and landing it twice
// would mean two revisions for one edit. The request-id journal that once
// answered a retry from a record was deleted with the parallel server source
// authority (ef85eceb7, 2026-08-20); a proposal is now an immutable ref named by
// its own revision, so a retry is the same ref pushed again and cannot make a
// second one. Moving a proposal ref to a different revision is what is refused.
const ZERO = '0'.repeat(40)
const git = (gitDir, ...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env: {
  ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim()

test('a retried proposal push lands once, and moving a proposal ref is refused', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-proposal-retry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const gitDir = join(root, 'repo.git')
  execFileSync('git', ['init', '--bare', '--quiet', gitDir])
  const emptyTree = git(gitDir, 'mktree', '--missing') // empty tree object
  const first = git(gitDir, 'commit-tree', emptyTree, '-m', 'his one edit')
  const second = git(gitDir, 'commit-tree', emptyTree, '-m', 'a different edit')
  const args = { gitDir, project: 'paper', daemonId: 'mini:testing' }
  const ref = proposalRef({ daemonId: args.daemonId, branch: 'main', revision: first })

  // The first attempt is a new immutable ref.
  assert.equal(await validateProposalUpdates({ ...args, input: `${ZERO} ${first} ${ref}\n` }), true)
  git(gitDir, 'update-ref', ref, first)

  // The retry pushes the same revision to the same ref: accepted, and a no-op.
  assert.equal(await validateProposalUpdates({ ...args, input: `${first} ${first} ${ref}\n` }), true)
  git(gitDir, 'update-ref', ref, first)
  assert.deepEqual((await listProposalRefs(gitDir)).map(item => item.revision), [first], 'one edit, one proposal')

  // Sending different bytes under the same ref is a caller bug and is refused,
  // not answered with the first result.
  await assert.rejects(validateProposalUpdates({ ...args, input: `${first} ${second} ${ref}\n` }), /immutable ref/)
  assert.deepEqual((await listProposalRefs(gitDir)).map(item => item.revision), [first])
})
