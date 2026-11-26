// A source room infers its document roots from the branch, and `.lean` is
// never inferred: a Lean companion beside a paper is source, not a document.
// A filed Lean document is different -- the project declares it as a root with
// format `lean` -- and before this a room published every revision without it,
// so the browser editor opened it empty (the room reconciled to "absent").
//
// The room now passes such declared roots as `declaredOnlyRoots`. They join the
// inferred roots when the binding configures none, and only when the room's
// tree holds the path as a regular file. An undeclared `.lean` stays out, and a
// binding with configured roots is unchanged.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }

async function published(t, { documentRoots = [], declaredOnlyRoots } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-declared-lean-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const working = join(root, 'working'), remote = join(root, 'server.git')
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  await execFile('git', ['init', '--bare', remote])
  await execFile('git', ['init', '-b', 'tlda/paper', working])
  await git('config', 'user.name', 'Declared root test')
  await git('config', 'user.email', 'declared@example.test')
  writeFileSync(join(working, 'doc.md'), '# Doc\n\nHello.\n')
  writeFileSync(join(working, 'proof.lean'), 'theorem two : 1 + 1 = 2 := rfl\n')
  writeFileSync(join(working, 'companion.lean'), 'theorem companion : True := trivial\n')
  symlinkSync('proof.lean', join(working, 'linked.lean'))
  await git('add', '.')
  await git('commit', '-qm', 'Source')
  const sync = createGitProjectSync({
    sourceDir: working, project: 'paper', daemonId: 'declared', bindingId: 'paper', remote,
    documentRoots, ...(declaredOnlyRoots ? { declaredOnlyRoots } : {}), log: quiet,
  })
  // The shape of a whole-file submission through the room (POST
  // source-room/files, which is how a Lean upload is filed): the room's tree
  // is materialized and published.
  const result = await sync.submitRoomFiles({
    files: [{ path: 'doc.md', content: '# Doc\n\nHello, edited.\n' }],
    expectedRevision: null, hasExpectedRevision: true,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  return (await git('ls-tree', '-r', '--name-only', result.revision)).split('\n').filter(Boolean)
}

test('a declared lean root is published beside the inferred roots; an undeclared companion is not', async t => {
  assert.deepEqual(await published(t, { declaredOnlyRoots: ['proof.lean'] }), ['doc.md', 'proof.lean'])
})

test('without the declaration the room publishes the inferred roots only (the counterfactual)', async t => {
  assert.deepEqual(await published(t), ['doc.md'])
})

test('a declared lean root that is a symlink in the tree is not published', async t => {
  assert.deepEqual(await published(t, { declaredOnlyRoots: ['linked.lean'] }), ['doc.md'])
})

test('a declared lean root absent from the tree publishes nothing extra', async t => {
  assert.deepEqual(await published(t, { declaredOnlyRoots: ['missing.lean'] }), ['doc.md'])
})

test('a binding with configured roots is unchanged by declared-only roots', async t => {
  assert.deepEqual(await published(t, { documentRoots: ['doc.md'], declaredOnlyRoots: ['proof.lean'] }), ['doc.md'])
})
