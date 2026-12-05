import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
async function git(cwd, args) { return execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 }) }

// An accepted revision of `project` whose build tree is `inputs`, recorded where
// the daemon reads acceptance (refs/tlda/fetched/<project>). A book item's
// book-owned paths are carried from these accepted inputs.
async function acceptInputs(checkout, project, inputs) {
  const tree = (await git(checkout, ['rev-parse', `${inputs}^{tree}`])).stdout.trim()
  const revision = (await git(checkout, ['commit-tree', tree, '-p', inputs, '-m', 'tlda project revision', '-m', `Tlda-Build-Tree: ${inputs}`])).stdout.trim()
  await git(checkout, ['update-ref', `refs/tlda/fetched/${project}`, revision])
  return revision
}

test('configured inputs enter the full build tree without capturing unrelated untracked files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-configured-inputs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Config input test'])
  await git(checkout, ['config', 'user.email', 'config@example.test'])
  writeFileSync(join(checkout, 'deck.qmd'), '# Deck\n')
  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: default\n  pre-render: python3 "bin/generate homework.py"\nfilters:\n  - hooks/solution.lua\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'project config'])
  await git(checkout, ['checkout', '-b', 'tlda/deck'])
  mkdirSync(join(checkout, 'bin'))
  mkdirSync(join(checkout, 'filters'))
  symlinkSync('filters', join(checkout, 'hooks'))
  writeFileSync(join(checkout, 'bin/generate homework.py'), 'print("generate")\n')
  writeFileSync(join(checkout, 'filters/solution.lua'), 'return {}\n')
  writeFileSync(join(checkout, 'private.txt'), 'unrelated untracked work\n')
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'deck', daemonId: 'test', bindingId: 'deck', remote, documentRoots: ['deck.qmd'] })
  const watched = await sync.watchedMembers()
  assert.ok(watched.includes('bin/generate homework.py'))
  assert.ok(watched.includes('filters/solution.lua'))
  const settled = await sync.editClusterSettled()
  assert.equal(settled.status, 'SubmittedToBuildQueue')
  const message = (await git(remote, ['show', '-s', '--format=%B', settled.revision])).stdout
  const buildTree = parseBuildTreeTrailer(message)
  assert.ok(buildTree)
  assert.equal((await git(remote, ['show', `${buildTree}:bin/generate homework.py`])).stdout, 'print("generate")\n')
  assert.equal((await git(remote, ['show', `${buildTree}:filters/solution.lua`])).stdout, 'return {}\n')
  assert.equal((await git(remote, ['show', `${buildTree}:hooks`])).stdout, 'filters')
  const files = (await git(remote, ['ls-tree', '-r', '--name-only', buildTree])).stdout
  assert.doesNotMatch(files, /private.txt/)
  const filteredFiles = (await git(remote, ['ls-tree', '-r', '--name-only', settled.revision])).stdout
  // Nothing is accepted yet, so there is no base to carry book-owned paths
  // from: the project's own files are its book-level files.
  assert.match(filteredFiles, /bin\/generate homework.py/, 'with no accepted inputs, the project\'s own book-level files are in its revision')
})

test('a main merge completed during settle keeps its history and index, then the next settle publishes it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-main-merge-during-settle-'))
  const checkout = join(root, 'checkout')
  const upstream = join(root, 'main-worktree')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Merge continuity test'])
  await git(checkout, ['config', 'user.email', 'merge@example.test'])
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\n')
  writeFileSync(join(checkout, 'chapter.tex'), 'old shared input\n')
  writeFileSync(join(checkout, 'notes.txt'), 'notes\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'base'])
  await git(checkout, ['checkout', '-b', 'tlda/paper'])
  writeFileSync(join(checkout, 'notes.txt'), 'draft notes\n')
  await git(checkout, ['commit', '-qam', 'independent draft'])
  await git(checkout, ['worktree', 'add', upstream, 'main'])
  writeFileSync(join(upstream, 'chapter.tex'), 'latest shared input\n')
  await git(upstream, ['commit', '-qam', 'shared input on main'])
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\nA pending authored edit.\n')
  let merged = null
  let mergedIndex = null
  const submitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'merge-test', bindingId: 'paper',
    remote, documentRoots: ['main.tex'], onSubmitted: value => submitted.push(value),
    runGit: async (args, options = {}) => {
      if (!merged && args[0] === 'commit-tree') {
        await git(checkout, ['merge', '--no-edit', 'main'])
        merged = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
        mergedIndex = (await git(checkout, ['ls-files', '--stage'])).stdout
      }
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
    },
  })
  const raced = await sync.editClusterSettled()
  assert.ok(merged, 'the actual Git merge must run during the captured settle')
  assert.equal(raced.status, 'checkout-head-changed')
  assert.equal(raced.ok, false)
  assert.equal((await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim(), merged)
  assert.equal((await git(checkout, ['ls-files', '--stage'])).stdout, mergedIndex)
  assert.equal(submitted.length, 0, 'the obsolete source projection must not reach the server')
  await assert.rejects(git(checkout, ['rev-parse', '--verify', 'refs/tlda/project/paper']))
  const next = await sync.editClusterSettled()
  assert.equal(next.status, 'SubmittedToBuildQueue')
  await git(checkout, ['merge-base', '--is-ancestor', merged, 'HEAD'])
  await git(checkout, ['merge-base', '--is-ancestor', 'main', 'HEAD'])
  assert.equal((await git(checkout, ['show', 'HEAD:chapter.tex'])).stdout, 'latest shared input\n')
  assert.equal((await git(checkout, ['show', 'HEAD:main.tex'])).stdout, '\\input{chapter}\nA pending authored edit.\n')
  assert.equal((await git(checkout, ['show', 'HEAD:notes.txt'])).stdout, 'draft notes\n')
})

test('a merge starting after the settle CAS cannot overwrite or lose the author index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-index-lock-'))
  const checkout = join(root, 'checkout')
  const upstream = join(root, 'upstream')
  const remote = join(root, 'remote.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\n')
  writeFileSync(join(checkout, 'chapter.tex'), 'old shared input\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'base'])
  await git(checkout, ['checkout', '-b', 'tlda/paper'])
  // Left uncommitted, so the settle commits it and moves the branch: only a
  // settle that publishes an index takes the author's lock, and that is the
  // case a merge starting after the CAS must not lose.
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\nAuthored edit.\n')
  await git(checkout, ['worktree', 'add', upstream, 'main'])
  writeFileSync(join(upstream, 'chapter.tex'), 'latest shared input\n')
  await git(upstream, ['commit', '-qam', 'shared input on main'])
  const authorIndex = (await git(checkout, ['ls-files', '--stage'])).stdout
  let attempted = false
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'merge-test', bindingId: 'paper',
    remote, documentRoots: ['main.tex'],
    runGit: async (args, options = {}) => {
      const result = await execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
      if (!attempted && args[0] === 'update-ref' && args[1] === 'refs/heads/tlda/paper') {
        attempted = true
        const indexPath = (await git(checkout, ['rev-parse', '--git-path', 'index'])).stdout.trim()
        assert.ok(existsSync(join(checkout, `${indexPath}.lock`)), 'Git index lock must span the successful CAS')
        await assert.rejects(git(checkout, ['merge', '--no-commit', 'main']), error => /index\.lock|Unable to write index/.test(error.stderr))
        assert.equal((await git(checkout, ['ls-files', '--stage'])).stdout, authorIndex)
      }
      return result
    },
  })
  assert.equal((await sync.editClusterSettled()).status, 'SubmittedToBuildQueue')
  assert.ok(attempted, 'a real Git merge must be attempted after the successful branch CAS')
  assert.equal((await git(checkout, ['diff', '--cached', '--name-only'])).stdout, '')
  await git(checkout, ['merge', '--no-edit', 'main'])
  await git(checkout, ['merge-base', '--is-ancestor', 'main', 'HEAD'])
  assert.equal(readFileSync(join(checkout, 'chapter.tex'), 'utf8'), 'latest shared input\n')
  assert.equal(readFileSync(join(checkout, 'main.tex'), 'utf8'), '\\input{chapter}\nAuthored edit.\n')
})

test('staging during closure computation preserves the newer author index without publishing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-staging-'))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'remote.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'tlda/paper', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'Original.\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'base'])
  const head = (await git(checkout, ['rev-parse', 'HEAD'])).stdout
  writeFileSync(join(checkout, 'main.tex'), 'First edit.\n')
  let stagedIndex = null
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'merge-test', bindingId: 'paper',
    remote, documentRoots: ['main.tex'],
    runGit: async (args, options = {}) => {
      if (stagedIndex === null && args[0] === 'commit-tree') {
        writeFileSync(join(checkout, 'main.tex'), 'Newly staged authored edit.\n')
        await git(checkout, ['add', 'main.tex'])
        stagedIndex = (await git(checkout, ['ls-files', '--stage'])).stdout
      }
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
    },
  })
  assert.equal((await sync.editClusterSettled()).status, 'checkout-index-changed')
  assert.ok(stagedIndex)
  assert.equal((await git(checkout, ['rev-parse', 'HEAD'])).stdout, head)
  assert.equal((await git(checkout, ['ls-files', '--stage'])).stdout, stagedIndex)
  assert.equal((await git(checkout, ['show', ':main.tex'])).stdout, 'Newly staged authored edit.\n')
  await assert.rejects(git(checkout, ['rev-parse', '--verify', 'refs/tlda/project/paper']))
})

test('concurrent project pushes from one checkout use immutable owning remotes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-concurrent-remotes-'))
  const checkout = join(root, 'checkout')
  const paperRemote = join(root, 'paper.git')
  const responseRemote = join(root, 'response.git')
  await git(root, ['init', '--bare', paperRemote])
  await git(root, ['init', '--bare', responseRemote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'shared\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'shared'])
  const revision = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const paper = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper', remote: paperRemote })
  const response = createGitProjectSync({ sourceDir: checkout, project: 'response', daemonId: 'daemon-a', bindingId: 'response', remote: responseRemote })

  const [paperPush, responsePush] = await Promise.all([
    paper.pushRevision(revision),
    response.pushRevision(revision),
  ])
  assert.equal((await git(paperRemote, ['rev-parse', paperPush.proposalRef])).stdout.trim(), revision)
  assert.equal((await git(responseRemote, ['rev-parse', responsePush.proposalRef])).stdout.trim(), revision)
})

test('settle submits an immutable daemon proposal and HeadChanged fetches exact head', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-git-sync-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\n')
  writeFileSync(join(checkout, 'chapter.tex'), 'one\n')
  writeFileSync(join(checkout, 'notes.txt'), 'not project source\n')
  await git(checkout, ['add', 'main.tex', 'chapter.tex', 'notes.txt'])
  await git(checkout, ['commit', '-m', 'base'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(checkout, ['push', 'tlda', `${base}:refs/tlda/source/paper`])
  await git(checkout, ['update-ref', 'refs/tlda/applied/binding-a', base])
  await git(checkout, ['fetch', 'tlda', '+refs/tlda/source/paper:refs/tlda/fetched/paper'])
  const baseTree = (await git(checkout, ['rev-parse', `${base}^{tree}`])).stdout.trim()
  const remoteSibling = (await git(checkout, ['commit-tree', baseTree, '-p', base, '-m', 'external remote head'])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/tlda/remote/observed', remoteSibling])

  const submitted = []
  const arrived = []
  const gitCalls = []
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'paper',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    onSubmitted: value => submitted.push(value),
    onMirrorArrived: value => arrived.push(value),
    runGit: async (args, options = {}) => {
      gitCalls.push(args)
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
    },
  })
  writeFileSync(join(checkout, 'chapter.tex'), 'two\n')
  await sync.standOnWorkBranch()
  gitCalls.length = 0
  const proposal = await sync.editClusterSettled()
  assert.equal(proposal.status, 'SubmittedToBuildQueue')
  assert.equal(submitted.length, 1)
  assert.match(proposal.proposalRef, new RegExp(`^refs/tlda/proposals/daemon-a/main/${proposal.revision}$`))
  assert.equal((await git(remote, ['rev-parse', proposal.proposalRef])).stdout.trim(), proposal.revision)
  await git(checkout, ['merge-base', '--is-ancestor', remoteSibling, proposal.revision])
  assert.deepEqual((await git(remote, ['ls-tree', '-r', '--name-only', proposal.revision])).stdout.trim().split('\n'), ['chapter.tex', 'main.tex'])
  await assert.rejects(git(remote, ['cat-file', '-e', `${proposal.revision}:notes.txt`]))
  // Since 28c341f66 the revision is the closure, cut from the settled branch
  // commit (filteredProjectCommit), so a settle reads the tree and, for a TeX
  // root like this one, extracts it to resolve the closure. Only qmd, html and
  // Markdown roots populate selectively without extraction
  // (git-project-sync-markdown-selective.test.mjs holds that property).
  assert.ok(gitCalls.some(args => args[0] === 'archive'), 'a TeX root resolves its closure from the extracted tree')
  assert.equal((await git(remote, ['rev-parse', 'refs/tlda/source/paper'])).stdout.trim(), base, 'submission does not advance shared head')

  await git(remote, ['update-ref', 'refs/tlda/source/paper', proposal.revision, base])
  const mirrored = await sync.headChanged(proposal.revision)
  assert.equal(arrived.at(-1).revision, proposal.revision)
  // The accepted head is parked, not applied. It is reachable at the fetched ref
  // and the applied ref stays where it was, because nothing advances it now.
  assert.equal(mirrored.status, 'observed')
  assert.equal((await git(checkout, ['rev-parse', 'refs/tlda/fetched/paper'])).stdout.trim(), proposal.revision)
  assert.equal((await git(checkout, ['rev-parse', 'refs/tlda/applied/binding-a'])).stdout.trim(), base)
})

test('explicit same-revision rebuild reaches proposal admission metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-force-rebuild-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), 'paper\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'paper'])
  const submitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'paper',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    documentRoots: ['main.tex'],
    onSubmitted: value => submitted.push(value),
  })

  const first = await sync.submitCurrent()
  const rebuilt = await sync.submitCurrent({ forceRebuild: true })
  assert.equal(rebuilt.revision, first.revision)
  assert.equal(submitted[0].forceRebuild, false)
  assert.equal(submitted[1].forceRebuild, true)
})

test('missing canonical source ref is pre-first-acceptance, while other fetch failures remain errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-missing-shared-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), 'paper\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'paper'])

  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'mini-testing', bindingId: 'binding-a' })
  assert.deepEqual(await sync.headChanged(), { ok: true, status: 'no-shared-head', revision: null })

  const denied = Object.assign(new Error('authentication failed'), { stderr: 'fatal: Authentication failed' })
  const broken = createGitProjectSync({
    sourceDir: checkout,
    project: 'paper',
    daemonId: 'mini-testing',
    bindingId: 'binding-a',
    runGit: async () => { throw denied },
  })
  await assert.rejects(broken.headChanged(), /authentication failed/)
})

// bin/settle-does-not-echo-a-proposal-test.mjs covers `equal-tree` too, from the
// tester's side. Both are deliberate and neither is duplication: that one is the
// independent-authorship proof and additionally asserts the REMOTE, so a push
// that pushed and forgot to fire onSubmitted would not satisfy it. This one runs
// inside `node --test` with the rest of the suite, which is where a future
// regression actually gets caught — a standalone harness in bin/ only runs when
// someone remembers it. Neither is red on main: the equal-tree line is
// byte-identical on both branches and only its line number moved, so these are
// coverage for live code that had none, not violations.
//
// Under parking, this comparison is the ONLY thing standing between a settle and
// a proposal duplicating what the server already accepted. It used to be covered
// by 'accepted mirror with no local difference produces no proposal echo', whose
// premise was that headChanged returned 'merged' — so the merge made the trees
// equal by construction and the branch was reached for free. Nothing makes them
// equal now, which is exactly why the branch matters more and needs its own test.
test('a settle whose tree already equals the shared head submits no proposal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-equal-tree-'))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'remote')
  for (const dir of [checkout, remote]) {
    await git(root, ['init', '-b', 'main', dir])
    await git(dir, ['config', 'user.name', 'fixture'])
    await git(dir, ['config', 'user.email', 'fixture@example.test'])
    // Identical bytes, independent histories: the person's tree already says what
    // the server accepted, without either side descending from the other.
    writeFileSync(join(dir, 'main.tex'), 'same bytes\n')
    await git(dir, ['add', 'main.tex'])
    await git(dir, ['commit', '-m', 'paper'])
  }
  const revision = (await git(remote, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(remote, ['update-ref', 'refs/tlda/source/paper', revision])

  const submitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    branch: 'main', remote, documentRoots: ['main.tex'],
    log: { info: () => {}, warn: () => {}, error: () => {} },
    onSubmitted: event => submitted.push(event),
  })

  assert.deepEqual(await sync.headChanged(revision), { ok: true, status: 'observed', revision })

  await sync.standOnWorkBranch()
  const settled = await sync.editClusterSettled()

  assert.equal(settled.status, 'equal-tree', 'the trees are equal, so there is nothing to propose')
  assert.equal(submitted.length, 0, 'no proposal may duplicate what the server already accepted')
  assert.equal(
    (await git(remote, ['for-each-ref', '--format=%(refname)', 'refs/tlda/proposals'])).stdout.trim(), '',
    'and none reached the remote',
  )
})

// The other branch of the missing-dependency skip. A reference to a file that
// does not exist anywhere is a defect in the document, not an unstaged file —
// and the two are logged differently for that reason. Both must skip: neither
// may stop the project submitting. The revision that results will not build,
// which is correct and is not asserted against here.
test('a reference to a file that does not exist skips without stopping the settle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-broken-ref-'))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'remote.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'chapter one\n')
  writeFileSync(join(checkout, 'chapter2.tex'), 'chapter two\n')
  await git(checkout, ['add', 'main.tex', 'chapter2.tex'])
  await git(checkout, ['commit', '-m', 'the author writes their paper'])
  // Tracked, committed, and now pointing at BOTH a real chapter and a file that
  // is nowhere: not on disk, not in the index, not in HEAD. chapter2 has to be
  // \input too, or it is not in the closure and its presence in the revision
  // would prove nothing.
  writeFileSync(join(checkout, 'main.tex'), 'chapter one\n\\input{chapter2}\n\\input{nowhere}\n')

  const submitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    branch: 'main', remote, documentRoots: ['main.tex'],
    log: { info: () => {}, warn: () => {}, error: () => {} },
    onSubmitted: event => submitted.push(event),
  })

  await sync.standOnWorkBranch()
  const settled = await sync.editClusterSettled()

  // The positive half is the contract. "nowhere.tex is absent" is also what a
  // completely broken repair produces; "chapter2.tex still reached the server"
  // is not.
  assert.equal(settled.status, 'SubmittedToBuildQueue', 'a broken reference must not stop the settle')
  assert.equal(submitted.length, 1)
  assert.deepEqual(
    (await git(remote, ['ls-tree', '-r', '--name-only', settled.revision])).stdout.trim().split('\n').sort(),
    ['chapter2.tex', 'main.tex'],
    'every other file in the build still reached the server',
  )
})

test('project revisions carry base build requirements while filtering ordinary closure changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-requirement-carry-'))
  const checkout = join(root, 'checkout')
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  const write = (file, content) => {
    const target = join(checkout, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  write('_quarto.yml', 'project:\n  type: book\n')
  write('bin/check-book.mjs', 'book checker\n')
  write('shared/book-only.qmd', 'book-only shared source\n')
  write('shared/shared-code.qmd', 'shared source from base\n')
  write('assets/required.svg', '<svg>from base</svg>\n')
  write('chapter.qmd', [
    '{{< include old.qmd >}}',
    '{{< include changed.qmd >}}',
    '{{< include shared/shared-code.qmd >}}',
    '![](assets/required.svg)',
  ].join('\n') + '\n')
  write('old.qmd', 'old member\n')
  write('changed.qmd', 'old bytes\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base project tree'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  await acceptInputs(checkout, 'book-item', base)
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'book-item',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    documentRoots: ['chapter.qmd'],
  })

  // The room dropped every protected path and one ordinary required file.
  // It also made normal closure edits: one dependency changed, another was
  // added, and the no-longer-referenced dependency was deleted.
  await git(checkout, ['rm', '-r', '_quarto.yml', 'bin', 'shared', 'assets', 'old.qmd'])
  write('chapter.qmd', [
    '{{< include changed.qmd >}}',
    '{{< include added.qmd >}}',
    '{{< include shared/shared-code.qmd >}}',
    '{{< include bin/room-only.qmd >}}',
    '![](assets/required.svg)',
  ].join('\n') + '\n')
  write('changed.qmd', 'new bytes\n')
  write('added.qmd', 'new member\n')
  write('bin/room-only.qmd', 'not authorized\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-m', 'room tree without book requirements'])
  const missingRoomTree = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()

  const missingRoomRevision = (await sync.projectRevision(missingRoomTree)).commit
  const missingRoomPaths = (await git(checkout, ['ls-tree', '-r', '--name-only', missingRoomRevision])).stdout.trim().split('\n').sort()
  assert.ok(missingRoomPaths.includes('_quarto.yml'), 'the base Quarto config survives when absent from the room')
  assert.ok(missingRoomPaths.includes('bin/check-book.mjs'), 'base bin files survive when absent from the room')
  assert.ok(missingRoomPaths.includes('shared/book-only.qmd'), 'unreferenced base shared files survive')
  assert.ok(missingRoomPaths.includes('shared/shared-code.qmd'), 'base shared dependencies survive when absent from the room')
  assert.ok(missingRoomPaths.includes('assets/required.svg'), 'a dependency missing from the room is carried from the base')
  assert.equal((await git(checkout, ['show', `${missingRoomRevision}:_quarto.yml`])).stdout, 'project:\n  type: book\n')
  assert.equal((await git(checkout, ['show', `${missingRoomRevision}:shared/shared-code.qmd`])).stdout, 'shared source from base\n')
  assert.equal((await git(checkout, ['show', `${missingRoomRevision}:assets/required.svg`])).stdout, '<svg>from base</svg>\n')
  assert.equal((await git(checkout, ['show', `${missingRoomRevision}:changed.qmd`])).stdout, 'new bytes\n')
  assert.equal((await git(checkout, ['show', `${missingRoomRevision}:added.qmd`])).stdout, 'new member\n')
  assert.ok(!missingRoomPaths.includes('bin/room-only.qmd'), 'an item cannot add a file inside the book-owned bin path')
  assert.ok(!missingRoomPaths.includes('old.qmd'), 'an ordinary closure member removed from the room stays deleted')

  // A present book config is still owned by the base. The room may not edit it.
  await git(checkout, ['checkout', '-b', 'room-with-config-edit', base])
  write('_quarto.yml', 'project:\n  type: website\n')
  write('bin/check-book.mjs', 'room edit\n')
  write('shared/book-only.qmd', 'room edit\n')
  write('bin/generate-handout.py', 'print("room only")\n')
  await git(checkout, ['add', '_quarto.yml', 'bin/check-book.mjs', 'shared/book-only.qmd', 'bin/generate-handout.py'])
  await git(checkout, ['commit', '-m', 'room config edit'])
  const configPresentRoom = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const configPresentSubmission = await sync.projectRevision(configPresentRoom)
  const configPresentRevision = configPresentSubmission.commit
  // The report names every dropped book-owned path whatever its type: a new
  // generator script and an edited config, not only .tex/.md/.qmd documents.
  assert.deepEqual(
    [...configPresentSubmission.dropped].sort(),
    ['_quarto.yml', 'bin/check-book.mjs', 'bin/generate-handout.py', 'shared/book-only.qmd'],
    'dropped book-owned paths are all named, of any file type',
  )
  assert.equal((await git(checkout, ['show', `${configPresentRevision}:_quarto.yml`])).stdout, 'project:\n  type: book\n')
  assert.equal((await git(checkout, ['show', `${configPresentRevision}:bin/check-book.mjs`])).stdout, 'book checker\n')
  assert.equal((await git(checkout, ['show', `${configPresentRevision}:shared/book-only.qmd`])).stdout, 'book-only shared source\n')
})

test('an item settle carries missing book-owned paths from its base into the submitted revision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-book-path-carry-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  const write = (file, content) => {
    const target = join(checkout, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  write('_quarto.yml', 'project:\n  type: book\n')
  write('bin/check-book.mjs', 'book checker\n')
  write('shared/book-only.qmd', 'book-only shared source\n')
  write('shared/shared-code.qmd', 'shared source from base\n')
  write('chapter.qmd', [
    '{{< include old.qmd >}}',
    '{{< include changed.qmd >}}',
    '{{< include shared/shared-code.qmd >}}',
  ].join('\n') + '\n')
  write('old.qmd', 'old member\n')
  write('changed.qmd', 'old bytes\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base item tree'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const acceptedRevision = await acceptInputs(checkout, 'book-item', base)
  await git(checkout, ['push', 'tlda', `${acceptedRevision}:refs/tlda/source/book-item`])
  await git(checkout, ['update-ref', 'refs/tlda/applied/binding-a', acceptedRevision])
  await git(checkout, ['fetch', 'tlda', '+refs/tlda/source/book-item:refs/tlda/fetched/book-item'])

  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'book-item',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    remote: 'tlda',
    documentRoots: ['chapter.qmd'],
  })
  await sync.standOnWorkBranch()

  // The room removes the book-owned paths, stages a protected-path addition,
  // and makes ordinary closure changes in the same settle.
  await git(checkout, ['rm', '-r', '--', '_quarto.yml', 'bin', 'shared', 'old.qmd'])
  write('chapter.qmd', [
    '{{< include changed.qmd >}}',
    '{{< include added.qmd >}}',
    '{{< include shared/shared-code.qmd >}}',
    '{{< include bin/room-only.qmd >}}',
  ].join('\n') + '\n')
  write('changed.qmd', 'new bytes\n')
  write('added.qmd', 'new member\n')
  write('bin/room-only.qmd', 'not authorized\n')
  await git(checkout, ['add', '-A'])

  const settled = await sync.editClusterSettled()
  assert.equal(settled.status, 'SubmittedToBuildQueue')
  const paths = (await git(remote, ['ls-tree', '-r', '--name-only', settled.revision])).stdout.trim().split('\n').sort()
  assert.ok(paths.includes('_quarto.yml'), 'the settle preserves the base Quarto config')
  assert.ok(paths.includes('bin/check-book.mjs'), 'the settle preserves base bin files')
  assert.ok(paths.includes('shared/book-only.qmd'), 'the settle preserves unreferenced base shared files')
  assert.ok(paths.includes('shared/shared-code.qmd'), 'the settle preserves a referenced base shared file')
  assert.equal((await git(remote, ['show', `${settled.revision}:_quarto.yml`])).stdout, 'project:\n  type: book\n')
  assert.equal((await git(remote, ['show', `${settled.revision}:bin/check-book.mjs`])).stdout, 'book checker\n')
  assert.equal((await git(remote, ['show', `${settled.revision}:shared/shared-code.qmd`])).stdout, 'shared source from base\n')
  assert.equal((await git(remote, ['show', `${settled.revision}:changed.qmd`])).stdout, 'new bytes\n')
  assert.equal((await git(remote, ['show', `${settled.revision}:added.qmd`])).stdout, 'new member\n')
  assert.ok(!paths.includes('bin/room-only.qmd'), 'the settle excludes room-only files under book-owned prefixes')
  assert.ok(!paths.includes('old.qmd'), 'the settle retains ordinary closure deletions')
})

// A change confined to a book-owned path leaves the closure tree identical:
// the revision carries the base bytes for that path, and the edit reaches a
// build only through the build tree the new revision names. filteredProjectCommit
// creates that revision (the 2026-10-10 build-tree-move gate); settle must not
// then suppress its push as 'equal-tree' by comparing closure trees alone.
// Measured live 2026-10-31: an edit to shared/shared-style.qmd settled into a
// local revision naming the new build tree and was never pushed, so no build
// ever saw it and every later settle repeated the same full closure scan.
test('a book-owned-only edit submits a revision naming the moved build tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-book-owned-move-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  const write = (file, content) => {
    const target = join(checkout, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  write('shared/shared-code.qmd', 'shared source from base\n')
  write('chapter.qmd', '{{< include shared/shared-code.qmd >}}\nchapter body\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'book base'])
  // A second commit, so the first settle's working commit has a first parent:
  // book-level entries are carried from that parent, and against a root
  // commit there is no parent to carry from, which would leave the shared
  // file out of the first revision for an unrelated reason.
  write('chapter.qmd', '{{< include shared/shared-code.qmd >}}\nchapter body\nmore body\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base item tree'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(checkout, ['push', 'tlda', `${base}:refs/tlda/source/book-item`])
  await git(checkout, ['update-ref', 'refs/tlda/applied/binding-a', base])
  await git(checkout, ['fetch', 'tlda', '+refs/tlda/source/book-item:refs/tlda/fetched/book-item'])

  const submitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'book-item',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    remote: 'tlda',
    documentRoots: ['chapter.qmd'],
    onSubmitted: value => submitted.push(value),
  })
  await sync.standOnWorkBranch()

  write('chapter.qmd', '{{< include shared/shared-code.qmd >}}\nchapter body\nmore body\nnew line\n')
  const first = await sync.editClusterSettled()
  assert.equal(first.status, 'SubmittedToBuildQueue')
  // Server acceptance: the proposal becomes the shared head.
  await git(remote, ['update-ref', 'refs/tlda/source/book-item', first.revision, base])
  const mirrored = await sync.headChanged(first.revision)
  assert.equal(mirrored.status, 'observed')

  write('shared/shared-code.qmd', 'shared source edited\n')
  const second = await sync.editClusterSettled()
  assert.equal(second.status, 'SubmittedToBuildQueue', 'a book-owned-only edit must still reach the build queue')
  assert.notEqual(second.revision, first.revision)
  assert.equal(submitted.length, 2)
  assert.equal(
    (await git(remote, ['rev-parse', second.proposalRef])).stdout.trim(), second.revision,
    'the new revision reached the remote as a proposal',
  )
  const buildTreeOf = async revision => {
    const message = (await git(remote, ['log', '-1', '--format=%B', revision])).stdout
    return message.match(/^Tlda-Build-Tree: ([0-9a-f]{40})$/m)?.[1] ?? null
  }
  const secondBuildTree = await buildTreeOf(second.revision)
  assert.ok(secondBuildTree, 'the new revision names a build tree')
  assert.notEqual(secondBuildTree, await buildTreeOf(first.revision), 'and it is not the build tree already accepted')
  assert.equal(
    (await git(remote, ['show', `${secondBuildTree}:shared/shared-code.qmd`])).stdout, 'shared source edited\n',
    'a build assembling from the named tree sees the edited shared bytes',
  )

  const third = await sync.editClusterSettled()
  assert.equal(third.status, 'already-submitted', 'an unchanged checkout submits nothing further')
  assert.equal(submitted.length, 2)
})

test('a room submits identical build inputs once while server acceptance is pending', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-same-build-inputs-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), 'first text\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const tree = (await git(checkout, ['rev-parse', `${base}^{tree}`])).stdout.trim()
  const accepted = (await git(checkout, ['commit-tree', tree, '-p', base, '-m', 'accepted source', '-m', `Tlda-Build-Tree: ${base}`])).stdout.trim()
  await git(checkout, ['push', 'tlda', `${accepted}:refs/tlda/source/paper`])
  await git(checkout, ['fetch', 'tlda', '+refs/tlda/source/paper:refs/tlda/fetched/paper'])
  const submitted = []
  let overlayCount = 0
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'paper',
    daemonId: 'source-room:paper',
    bindingId: 'binding-a',
    remote: 'tlda',
    documentRoots: ['main.tex'],
    preserveAcceptedBuildTree: true,
    onSubmitted: value => submitted.push(value),
    runGit: async (args, options = {}) => {
      // Different wall-clock seconds make different commit objects even when
      // an overlay's bytes and parent are identical, as on the live room path.
      const overlay = args[0] === 'commit-tree' && args.includes('tlda build tree for a room submission')
      const env = { ...process.env, ...options.env }
      if (overlay) env.GIT_COMMITTER_DATE = new Date(1800000000000 + ++overlayCount * 1000).toISOString()
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options, env })
    },
  })
  await sync.standOnWorkBranch()
  writeFileSync(join(checkout, 'main.tex'), 'browser edit\n')
  const first = await sync.editClusterSettled()
  assert.equal(first.status, 'SubmittedToBuildQueue')
  const second = await sync.editClusterSettled()
  assert.equal(second.status, 'already-submitted')
  assert.equal(second.revision, first.revision)
  assert.equal(submitted.length, 1, 'unchanged room inputs do not queue another build before acceptance')
  assert.ok(overlayCount >= 2, 'the control actually made distinct overlay commit objects')
  assert.equal((await git(remote, ['rev-parse', 'refs/tlda/source/paper'])).stdout.trim(), accepted)

  // A later genuine edit must still submit while the same old head is current.
  writeFileSync(join(checkout, 'main.tex'), 'another browser edit\n')
  const changed = await sync.editClusterSettled()
  assert.equal(changed.status, 'SubmittedToBuildQueue')
  assert.notEqual(changed.revision, first.revision)
  assert.equal(submitted.length, 2)
})

test('a work branch that is really the revision chain is migrated, and its history is kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-work-branch-migrate-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), 'the document\n')
  writeFileSync(join(checkout, 'notes.txt'), 'mine, and not a document\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()

  // The old world: the branch name holds a chain commit, and no chain ref exists.
  const tree = (await git(checkout, ['rev-parse', `${base}^{tree}`])).stdout.trim()
  const projection = (await git(checkout, ['commit-tree', tree, '-m', 'tlda project revision'])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', projection])

  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    documentRoots: ['main.tex'], log: { warn() {}, info() {}, error() {} },
  })
  const stood = await sync.standOnWorkBranch()
  assert.equal(stood.ok, true, `could not migrate: ${stood.reason || stood.status}`)
  assert.equal((await git(checkout, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), 'tlda/paper')

  // NOTHING IS DELETED: the chain's history is carried onto its own name before
  // the branch name changes hands, so every commit that existed is still
  // reachable — it just stops being called a branch.
  assert.equal((await git(checkout, ['rev-parse', 'refs/tlda/project/paper'])).stdout.trim(), projection)
  // And the branch now stands where the author does.
  assert.equal((await git(checkout, ['rev-parse', 'refs/heads/tlda/paper'])).stdout.trim(), base)

  // The author's non-document file is still in their working tree — the whole
  // reason the projection was never something to stand on.
  assert.equal((await git(checkout, ['status', '--porcelain'])).stdout.trim(), '')
  assert.deepEqual(
    (await git(checkout, ['ls-tree', '-r', '--name-only', 'HEAD'])).stdout.trim().split('\n').sort(),
    ['main.tex', 'notes.txt'],
  )
})

// Measured on testing, 22-25 October: 17 projects whose work branch tip is still
// a chain commit (`tlda project revision`) failed one build per daemon restart,
// 30 each, every one a fresh no-edit revision of an unchanged checkout. Each new
// process re-ran the adoption, moved the chain BACK onto the branch tip, and so
// the unchanged-closure gate compared against the wrong parent and minted a new
// commit -- a new sha the queue had never seen, so it was built again.
test('a restart does not rewind the revision chain onto a branch tip it has passed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-restart-chain-rewind-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), 'the document\n')
  writeFileSync(join(checkout, 'notes.txt'), 'a build input no document names\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  // The work branch stands on a full-tree commit carrying the chain subject,
  // which is how the stale projects on testing sit.
  const tree = (await git(checkout, ['rev-parse', `${base}^{tree}`])).stdout.trim()
  const branchTip = (await git(checkout, ['commit-tree', tree, '-p', base, '-m', 'tlda project revision'])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', branchTip])
  await git(checkout, ['checkout', '-q', 'tlda/paper'])

  const start = () => {
    const submitted = []
    const sync = createGitProjectSync({
      sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
      documentRoots: ['main.tex'], log: { warn() {}, info() {}, error() {} },
      onSubmitted: value => submitted.push(value),
    })
    return { sync, submitted }
  }

  const first = start()
  const before = await first.sync.editClusterSettled()
  assert.equal(before.ok, true, `first settle failed: ${before.reason || before.status}`)
  assert.equal((await git(checkout, ['rev-parse', 'refs/tlda/project/paper'])).stdout.trim(), before.revision)

  // A new daemon process, with nothing edited. A second later, because a commit
  // made in the same second as the first one has the same sha and would pass
  // without the fix.
  await new Promise(resolve => setTimeout(resolve, 1100))
  const second = start()
  const after = await second.sync.editClusterSettled()
  assert.equal(after.ok, true, `second settle failed: ${after.reason || after.status}`)
  assert.equal(after.revision, before.revision, 'an unchanged checkout must settle to the revision already submitted, not a new one')
  assert.equal((await git(checkout, ['rev-parse', 'refs/tlda/project/paper'])).stdout.trim(), before.revision)
})

// Work-branch adoption moves the revision chain forward only, never on a
// guess, and never over a concurrent writer. One test per case.
async function adoptionCheckout(name) {
  const root = mkdtempSync(join(tmpdir(), name))
  const checkout = join(root, 'checkout')
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'the document\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const tree = (await git(checkout, ['rev-parse', `${base}^{tree}`])).stdout.trim()
  const chainCommit = async (...parents) => (await git(checkout, ['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', 'tlda project revision'])).stdout.trim()
  const ref = async name => (await git(checkout, ['rev-parse', name])).stdout.trim()
  return { checkout, base, chainCommit, ref }
}
const adoptionSync = (checkout, extra = {}) => createGitProjectSync({
  sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
  documentRoots: ['main.tex'], log: { warn() {}, info() {}, error() {} }, ...extra,
})

test('adoption moves the chain forward onto a branch that is ahead of it', async () => {
  const { checkout, base, chainCommit, ref } = await adoptionCheckout('tlda-adopt-ahead-')
  const older = await chainCommit(base)
  const newer = await chainCommit(older)
  await git(checkout, ['update-ref', 'refs/tlda/project/paper', older])
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', newer])
  const stood = await adoptionSync(checkout).standOnWorkBranch()
  assert.equal(stood.ok, true, `adoption failed: ${stood.status}`)
  assert.equal(await ref('refs/tlda/project/paper'), newer)
})

test('adoption leaves a chain that has diverged from the branch where it is, and says so', async () => {
  const { checkout, base, chainCommit, ref } = await adoptionCheckout('tlda-adopt-diverged-')
  const chain = await chainCommit(base)
  const branch = (await git(checkout, ['commit-tree', `${base}^{tree}`, '-p', base, '-m', 'tlda project revision', '-m', 'other side'])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/tlda/project/paper', chain])
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', branch])
  const warnings = []
  const stood = await adoptionSync(checkout, { log: { warn: m => warnings.push(m), info() {}, error() {} } }).standOnWorkBranch()
  assert.equal(stood.ok, true, `adoption failed: ${stood.status}`)
  assert.equal(await ref('refs/tlda/project/paper'), chain, 'a divergent chain is the record of what was submitted and is not overwritten')
  assert.ok(warnings.some(m => /have diverged/.test(m)), 'and the divergence is reported')
})

test('an ancestry check that fails is an adoption failure, not a "no"', async () => {
  const { checkout, base, chainCommit, ref } = await adoptionCheckout('tlda-adopt-ancestry-error-')
  const older = await chainCommit(base)
  const newer = await chainCommit(older)
  await git(checkout, ['update-ref', 'refs/tlda/project/paper', older])
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', newer])
  const sync = adoptionSync(checkout, {
    runGit: async (args, options = {}) => {
      if (args[0] === 'merge-base') throw Object.assign(new Error('git merge-base timed out'), { code: null, killed: true, signal: 'SIGTERM' })
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
    },
  })
  const stood = await sync.standOnWorkBranch()
  assert.equal(stood.ok, false, 'a timed-out ancestry check must not be read as an answer')
  assert.match(stood.status, /could not tell whether/)
  assert.equal(await ref('refs/tlda/project/paper'), older, 'and nothing moves')
})

test('adoption refuses to overwrite a chain ref that moved under it, and decides again once', async () => {
  const { checkout, base, chainCommit, ref } = await adoptionCheckout('tlda-adopt-cas-')
  const older = await chainCommit(base)
  const middle = await chainCommit(older)
  const newer = await chainCommit(middle)
  await git(checkout, ['update-ref', 'refs/tlda/project/paper', older])
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', newer])
  let writes = 0
  const sync = adoptionSync(checkout, {
    runGit: async (args, options = {}) => {
      if (args[0] === 'update-ref' && args[1] === 'refs/tlda/project/paper' && writes++ === 0) {
        // Another worktree of the same repository writes first.
        await git(checkout, ['update-ref', 'refs/tlda/project/paper', middle])
      }
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
    },
  })
  const stood = await sync.standOnWorkBranch()
  assert.equal(stood.ok, true, `adoption failed: ${stood.status}`)
  assert.equal(writes, 2, 'the first write was refused by its expected old value, and the decision was made again')
  assert.equal(await ref('refs/tlda/project/paper'), newer)
})

test('adoption fails loudly when the chain ref keeps moving under it', async () => {
  const { checkout, base, chainCommit, ref } = await adoptionCheckout('tlda-adopt-cas-twice-')
  const older = await chainCommit(base)
  const newer = await chainCommit(older)
  await git(checkout, ['update-ref', 'refs/tlda/project/paper', older])
  await git(checkout, ['update-ref', 'refs/heads/tlda/paper', newer])
  let writes = 0
  let last = null
  const sync = adoptionSync(checkout, {
    runGit: async (args, options = {}) => {
      if (args[0] === 'update-ref' && args[1] === 'refs/tlda/project/paper') {
        // Before every write, another worktree moves the chain to a value other
        // than the one just read, still behind the branch, so each decision
        // is to adopt and each write is refused.
        writes += 1
        last = writes % 2 === 1 ? base : older
        await git(checkout, ['update-ref', 'refs/tlda/project/paper', last])
      }
      return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
    },
  })
  const stood = await sync.standOnWorkBranch()
  assert.equal(stood.ok, false)
  assert.match(stood.status, /moved again while adopting/)
  assert.equal(writes, 2, 'one re-read, then a refusal')
  assert.equal(await ref('refs/tlda/project/paper'), last, "the concurrent writer's value stands")
})

async function actorStampCheckout(name) {
  const root = mkdtempSync(join(tmpdir(), name))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  return { root, remote, checkout }
}

test('a settled revision stamps the observed actor on the commit', async () => {
  const { remote, checkout } = await actorStampCheckout('tlda-project-actor-stamp-')
  const seen = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote,
    log: { warn() {}, info() {}, error() {} },
    resolveActor: members => { seen.push(members); return { actor: 'fleet:agent-1' } },
  })
  writeFileSync(join(checkout, 'main.tex'), 'edited\n')
  const result = await sync.submitCurrent()
  assert.equal(result.ok, true)
  // Two commits per settle since 28c341f66, the full branch commit and the
  // closure revision, and each is stamped. Resolving reads, it does not
  // consume (settleActorRecords does, once), so both name the same actor.
  assert.deepEqual(seen, [['main.tex'], ['main.tex']])
  const branchCommit = (await git(checkout, ['rev-parse', 'refs/heads/tlda/paper'])).stdout.trim()
  for (const commit of [result.revision, branchCommit]) {
    const message = (await git(checkout, ['log', '-1', '--format=%B', commit])).stdout
    assert.match(message, /^Tlda-Actor: fleet:agent-1$/m, commit)
    assert.match(message, /^Tlda-Daemon: daemon-a$/m, commit)
    assert.doesNotMatch(message, /^Tlda-Actor-Unknown:/m, commit)
  }
})

test('a settled revision with no observed actor stamps an explicit unknown', async () => {
  const { remote, checkout } = await actorStampCheckout('tlda-project-actor-unknown-')
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote,
    log: { warn() {}, info() {}, error() {} },
    resolveActor: () => ({ unknown: 'no-observed-edit' }),
  })
  writeFileSync(join(checkout, 'main.tex'), 'edited\n')
  const result = await sync.submitCurrent()
  assert.equal(result.ok, true)
  const message = (await git(checkout, ['log', '-1', '--format=%B', result.revision])).stdout
  assert.match(message, /^Tlda-Actor-Unknown: no-observed-edit$/m)
  assert.match(message, /^Tlda-Daemon: daemon-a$/m)
})

test('a throwing actor resolver still commits, stamped record-failed', async () => {
  const { remote, checkout } = await actorStampCheckout('tlda-project-actor-throw-')
  const warnings = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote,
    log: { warn: line => warnings.push(line), info() {}, error() {} },
    resolveActor: () => { throw new Error('ingestor down') },
  })
  writeFileSync(join(checkout, 'main.tex'), 'edited\n')
  const result = await sync.submitCurrent()
  assert.equal(result.ok, true)
  // One lookup per stamped commit (the branch commit and the revision, since
  // 28c341f66), and each failure is said.
  assert.equal(warnings.length, 2)
  for (const line of warnings) assert.match(line, /revision actor lookup failed: ingestor down/)
  const message = (await git(checkout, ['log', '-1', '--format=%B', result.revision])).stdout
  assert.match(message, /^Tlda-Actor-Unknown: record-failed$/m)
})

test('a configured root the branch no longer holds is left out of the settle, and the project keeps syncing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-absent-root-'))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), 'paper\n')
  writeFileSync(join(checkout, 'notes.md'), '# notes\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'paper and notes'])
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    documentRoots: ['main.tex', 'notes.md'], log: { info() {}, warn() {}, error() {} },
  })
  const both = await sync.submitCurrent()
  assert.equal(both.ok, true)
  assert.deepEqual((await git(checkout, ['ls-tree', '--name-only', both.revision])).stdout.trim().split('\n').sort(), ['main.tex', 'notes.md'])

  await git(checkout, ['rm', '-q', 'notes.md'])
  await git(checkout, ['commit', '-qm', 'delete the notes'])
  const after = await sync.submitCurrent()
  assert.equal(after.ok, true, JSON.stringify(after))
  assert.deepEqual((await git(checkout, ['ls-tree', '--name-only', after.revision])).stdout.trim().split('\n'), ['main.tex'])

  // With no configured document left on the branch, the settle fails with a reason a person can act on.
  const orphan = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    documentRoots: ['notes.md'], log: { info() {}, warn() {}, error() {} },
  })
  await assert.rejects(orphan.submitCurrent(), /none of its documents is on the branch \(notes\.md not found\)/)
})

// chapter-why-randomization-works, 2026-12-05: a standalone project whose first
// commit had an invalid `_quarto.yml`. The tip fixed it, but the settle carried
// book-owned paths from its working commit's first parent, so the revision kept
// the invalid file and the server refused it. Nothing was accepted, so there is
// no base to carry from: the revision takes the project's own config.
test('a project with nothing accepted carries its own fixed config, not the previous commit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-own-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: default\nformat: [broken\n')
  writeFileSync(join(checkout, 'chapter.qmd'), '# Chapter\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'first state, invalid config'])
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'standalone',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    remote: 'tlda',
    documentRoots: ['chapter.qmd'],
  })
  await sync.standOnWorkBranch()

  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: default\n')
  const settled = await sync.editClusterSettled()
  assert.equal(settled.status, 'SubmittedToBuildQueue')
  assert.equal(
    (await git(remote, ['show', `${settled.revision}:_quarto.yml`])).stdout, 'project:\n  type: default\n',
    'the revision carries the config the project now has',
  )
  assert.ok(!settled.dropped?.includes('_quarto.yml'), 'the config edit is not reported as dropped')
})

test('a book item still carries book-owned paths from its accepted inputs, not its own edit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-item-accepted-base-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: book\n')
  writeFileSync(join(checkout, 'chapter.qmd'), '# Chapter\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'book base'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const accepted = await acceptInputs(checkout, 'book-item', base)
  await git(checkout, ['push', 'tlda', `${accepted}:refs/tlda/source/book-item`])
  await git(checkout, ['update-ref', 'refs/tlda/applied/binding-a', accepted])
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'book-item',
    daemonId: 'daemon-a',
    bindingId: 'binding-a',
    remote: 'tlda',
    documentRoots: ['chapter.qmd'],
  })
  await sync.standOnWorkBranch()

  // Two commits of local config edits: the second's first parent already holds
  // the first edit, which the previous-commit rule would have carried.
  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: website\n')
  writeFileSync(join(checkout, 'chapter.qmd'), '# Chapter\n\nmore\n')
  const first = await sync.editClusterSettled()
  assert.equal(first.status, 'SubmittedToBuildQueue')
  writeFileSync(join(checkout, 'chapter.qmd'), '# Chapter\n\nmore\n\nagain\n')
  const second = await sync.editClusterSettled()
  assert.equal(second.status, 'SubmittedToBuildQueue')
  for (const revision of [first.revision, second.revision]) {
    assert.equal(
      (await git(remote, ['show', `${revision}:_quarto.yml`])).stdout, 'project:\n  type: book\n',
      'the item revision keeps the accepted book config',
    )
  }
  assert.ok(first.dropped.includes('_quarto.yml'), 'the item\'s config edit is reported as dropped')
})
