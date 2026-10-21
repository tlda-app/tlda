import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'
import { buildTreeMessageBody, parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }
const original = '# Deck\n\n{{< include part.qmd >}}\n\n![Picture](picture.png)\n'

async function setup(t, { room = true, namesBuildTree = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-native-build-tree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'remote.git')
  const git = async (args, options = {}) => (await execFile('git', args, {
    cwd: checkout, encoding: 'utf8', timeout: 30000, ...options,
  })).stdout
  await execFile('git', ['init', '--bare', remote], { cwd: root })
  await execFile('git', ['init', '-b', 'main', checkout], { cwd: root })
  await git(['config', 'user.name', 'test author'])
  await git(['config', 'user.email', 'author@example.test'])
  await git(['remote', 'add', 'tlda', remote])
  mkdirSync(join(checkout, 'assets'))
  mkdirSync(join(checkout, 'bin'))
  writeFileSync(join(checkout, 'main.qmd'), original)
  writeFileSync(join(checkout, 'part.qmd'), 'Original included text.\n')
  writeFileSync(join(checkout, 'picture.png'), Buffer.from([0, 255, 1, 128]))
  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters: [chapter.qmd]\n')
  writeFileSync(join(checkout, '_quarto-slides.yml'), 'project:\n  type: default\n  render: [main.qmd]\nbook: null\n')
  writeFileSync(join(checkout, 'chapter.qmd'), '# Other chapter\n')
  writeFileSync(join(checkout, 'assets/style.scss'), 'body { color: black; }\n')
  symlinkSync('assets/style.scss', join(checkout, 'theme.scss'))
  writeFileSync(join(checkout, 'bin/pre-render.mjs'), 'process.exit(0)\n')
  chmodSync(join(checkout, 'bin/pre-render.mjs'), 0o755)
  await git(['add', '.'])
  await git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'Full build inputs'])
  const full = (await git(['rev-parse', 'HEAD'])).trim()
  const sourceFiles = ['_quarto.yml', 'main.qmd', 'part.qmd', 'picture.png']
  const env = { ...process.env, GIT_INDEX_FILE: join(root, 'source.index') }
  await git(['read-tree', '--empty'], { env })
  const entries = await git(['ls-tree', '-r', '-z', full, '--', ...sourceFiles])
  const args = ['update-index', '--add']
  for (const record of entries.split('\0').filter(Boolean)) {
    const [header, file] = record.split('\t')
    const [mode, , sha] = header.split(' ')
    args.push('--cacheinfo', `${mode},${sha},${file}`)
  }
  await git(args, { env })
  const sourceTree = (await git(['write-tree'], { env })).trim()
  const message = namesBuildTree ? `Accepted source\n\n${buildTreeMessageBody(full)}` : 'Accepted source'
  const accepted = (await git(['commit-tree', sourceTree, '-p', full, '-m', message])).trim()
  await git(['push', 'tlda', `${accepted}:refs/tlda/source/deck`])
  if (room) await git(['checkout', '--detach', accepted])
  const submitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'deck', daemonId: 'test-daemon', bindingId: 'test-binding',
    documentRoots: ['main.qmd'], log: quiet, preserveAcceptedBuildTree: room,
    onSubmitted: event => submitted.push(event),
  })
  await sync.headChanged(accepted)
  await sync.standOnWorkBranch()
  return { checkout, remote, git, sync, submitted, full, accepted, sourceFiles }
}

test('native queue settles preserve full accepted build inputs and accumulated edits', async t => {
  const { checkout, remote, git, sync, submitted, full, accepted, sourceFiles } = await setup(t)
  const firstText = `${original}\n`
  writeFileSync(join(checkout, 'main.qmd'), firstText)
  const first = await sync.editClusterSettled()
  assert.equal(first.status, 'SubmittedToBuildQueue')
  const buildTree = parseBuildTreeTrailer(await git(['log', '-1', '--format=%B', first.revision]))
  assert.equal(first.buildTree, buildTree)
  assert.equal(await git(['show', `${buildTree}:main.qmd`]), firstText)
  for (const file of ['_quarto-slides.yml', 'chapter.qmd', 'theme.scss', 'assets/style.scss', 'bin/pre-render.mjs']) {
    assert.equal(await git(['ls-tree', buildTree, '--', file]), await git(['ls-tree', full, '--', file]), file)
  }
  const revisionFiles = (await git(['ls-tree', '-r', '--name-only', first.revision])).trim().split('\n')
  assert.deepEqual(revisionFiles, sourceFiles, 'build-only files must not become source members')
  assert.deepEqual((await git(['ls-tree', '-r', '--name-only', 'HEAD'])).trim().split('\n'), sourceFiles,
    'the source room branch remains its source checkout')
  await git(['merge-base', '--is-ancestor', accepted, first.revision])
  await execFile('git', ['--git-dir', remote, 'cat-file', '-e', `${buildTree}:_quarto-slides.yml`])
  assert.equal((await git(['status', '--porcelain'])).trim(), '')

  // The first proposal has not been published. A second save must carry both
  // pending edits over the same accepted build tree, rather than only the last.
  writeFileSync(join(checkout, 'part.qmd'), 'Second native edit.\n')
  writeFileSync(join(checkout, 'picture.png'), Buffer.from([255, 0, 128, 1]))
  const second = await sync.editClusterSettled()
  assert.equal(second.status, 'SubmittedToBuildQueue')
  assert.equal(await git(['show', `${second.buildTree}:main.qmd`]), firstText)
  assert.equal(await git(['show', `${second.buildTree}:part.qmd`]), 'Second native edit.\n')
  assert.deepEqual(await git(['show', `${second.buildTree}:picture.png`], { encoding: 'buffer' }), Buffer.from([255, 0, 128, 1]))
  assert.equal(await git(['ls-tree', second.buildTree, '--', '_quarto-slides.yml']), await git(['ls-tree', full, '--', '_quarto-slides.yml']))
  assert.equal(submitted.length, 2)

  writeFileSync(join(checkout, 'main.qmd'), original)
  writeFileSync(join(checkout, 'part.qmd'), 'Original included text.\n')
  writeFileSync(join(checkout, 'picture.png'), Buffer.from([0, 255, 1, 128]))
  const undone = await sync.editClusterSettled()
  assert.equal(undone.status, 'SubmittedToBuildQueue', 'undo supersedes the earlier proposals even when it restores the accepted tree')
  const undoneRevision = (await git(['rev-parse', 'refs/tlda/project/deck'])).trim()
  assert.equal(parseBuildTreeTrailer(await git(['log', '-1', '--format=%B', undoneRevision])), full,
    'undo names the exact accepted build inputs, without copying or clearing prior proposals')
  assert.equal(submitted.length, 3)
  assert.equal((await sync.editClusterSettled()).status, 'already-submitted')
  assert.equal(submitted.length, 3, 'an unchanged settle does not submit the revert twice')
})

test('ordinary checkout settle keeps its own full branch as build inputs', async t => {
  const { checkout, git, sync } = await setup(t, { room: false })
  writeFileSync(join(checkout, 'main.qmd'), `${original}\n`)
  writeFileSync(join(checkout, 'assets/style.scss'), 'body { color: red; }\n')
  const result = await sync.editClusterSettled()
  assert.equal(result.status, 'SubmittedToBuildQueue')
  assert.equal(result.buildTree, (await git(['rev-parse', 'HEAD'])).trim())
  assert.equal(await git(['show', `${result.buildTree}:assets/style.scss`]), 'body { color: red; }\n')
})

test('a wider accepted projection does not turn absent room inputs into deletions', async t => {
  const { checkout, git, sync, full, accepted } = await setup(t)
  writeFileSync(join(checkout, 'main.qmd'), `${original}\nPending room edit.\n`)
  const pending = await sync.editClusterSettled()
  // Publication carries another dependency from the full inputs into its
  // source projection. It has never existed in this room's tracked tree.
  const env = { ...process.env, GIT_INDEX_FILE: join(checkout, '.git', 'wider.index') }
  await git(['read-tree', accepted], { env })
  const blob = (await git(['rev-parse', `${full}:assets/style.scss`])).trim()
  await git(['update-index', '--add', '--cacheinfo', `100644,${blob},assets/style.scss`], { env })
  const incoming = (await git(['commit-tree', (await git(['write-tree'], { env })).trim(), '-p', accepted,
    '-m', `Wider source projection\n\n${buildTreeMessageBody(full)}`])).trim()
  await git(['push', 'tlda', `${incoming}:refs/tlda/source/deck`])
  await sync.headChanged(incoming)
  rmSync(join(checkout, 'picture.png')) // An actual deletion still belongs to the author.
  const next = await sync.editClusterSettled()
  assert.equal(next.status, 'SubmittedToBuildQueue')
  assert.equal(await git(['ls-tree', next.buildTree, '--', 'assets/style.scss']),
    await git(['ls-tree', full, '--', 'assets/style.scss']))
  assert.equal((await git(['ls-tree', next.buildTree, '--', 'picture.png'])).trim(), '')
  assert.equal(await git(['show', `${next.buildTree}:main.qmd`]), `${original}\nPending room edit.\n`)
  await git(['merge-base', '--is-ancestor', incoming, next.revision])
  await git(['merge-base', '--is-ancestor', pending.revision, next.revision])
})

test('a room save retains incoming source ancestry after a native writer advances', async t => {
  const { checkout, git, sync, full, accepted } = await setup(t)
  writeFileSync(join(checkout, 'main.qmd'), `${original}\nPending room edit.\n`)
  const pending = await sync.editClusterSettled()
  // Another writer publishes while this room's proposal is still pending.
  // Source and full-input commits are distinct; neither accepted source
  // revision is an ancestor of the full input tree it names.
  const incoming = (await git(['commit-tree', `${accepted}^{tree}`, '-p', accepted,
    '-m', `Native publication\n\n${buildTreeMessageBody(full)}`])).trim()
  await git(['push', 'tlda', `${incoming}:refs/tlda/source/deck`])
  await sync.headChanged(incoming)
  const next = await sync.editClusterSettled()
  assert.equal(next.status, 'SubmittedToBuildQueue')
  await git(['merge-base', '--is-ancestor', incoming, next.revision])
  await git(['merge-base', '--is-ancestor', pending.revision, next.revision])
  assert.equal(await git(['show', `${next.buildTree}:main.qmd`]), `${original}\nPending room edit.\n`)
  assert.equal(await git(['show', `${next.buildTree}:chapter.qmd`]), '# Other chapter\n')
})

test('a native checkout receives a browser edit without fast-forwarding onto its filtered source tree', async t => {
  const { checkout, git, sync, full, accepted } = await setup(t, { room: false })
  const branch = (await git(['symbolic-ref', 'HEAD'])).trim()
  const text = `${original}\nBrowser edit.\n`
  writeFileSync(join(checkout, 'main.qmd'), text)
  await git(['add', 'main.qmd'])
  const inputs = (await git(['commit-tree', (await git(['write-tree'])).trim(), '-p', full, '-m', 'Browser full inputs'])).trim()
  const blob = (await git(['rev-parse', `${inputs}:main.qmd`])).trim()
  await git(['read-tree', accepted])
  await git(['update-index', '--cacheinfo', `100644,${blob},main.qmd`])
  const revision = (await git(['commit-tree', (await git(['write-tree'])).trim(), '-p', accepted, '-m', `Browser source\n\n${buildTreeMessageBody(inputs)}`])).trim()
  await git(['reset', '--hard', full])
  await git(['push', 'tlda', `${revision}:refs/tlda/source/deck`, `${inputs}:refs/tlda/build-tree/deck`])
  writeFileSync(join(checkout, 'assets/style.scss'), 'body { color: pink; }\n')
  assert.equal((await sync.headChanged(revision)).status, 'observed')
  assert.equal((await git(['rev-parse', branch])).trim(), full)
  assert.match(await git(['diff', '--', 'assets/style.scss']), /pink/,
    'an active native writer keeps both their branch and dirty content')
  writeFileSync(join(checkout, 'assets/style.scss'), 'body { color: black; }\n')
  assert.equal((await sync.headChanged(revision)).status, 'advanced')
  assert.equal((await git(['rev-parse', branch])).trim(), inputs)
  assert.equal(await git(['show', 'HEAD:main.qmd']), text)
  for (const file of ['chapter.qmd', '_quarto-slides.yml', 'assets/style.scss', 'theme.scss', 'bin/pre-render.mjs']) {
    assert.equal(await git(['ls-tree', 'HEAD', '--', file]), await git(['ls-tree', full, '--', file]), file)
  }
  assert.equal((await git(['rev-parse', 'refs/tlda/project/deck'])).trim(), revision,
    'source membership still follows the accepted source revision')
  const equivalentInputs = (await git(['commit-tree', `${inputs}^{tree}`, '-p', full, '-m', 'Another checkpoint of identical inputs'])).trim()
  const sameInputs = (await git(['commit-tree', `${revision}^{tree}`, '-p', revision, '-p', equivalentInputs,
    '-m', `Another accepted revision of the same inputs\n\n${buildTreeMessageBody(equivalentInputs)}`])).trim()
  await git(['push', 'tlda', `${sameInputs}:refs/tlda/source/deck`])
  assert.equal((await sync.headChanged(sameInputs)).status, 'advanced')
  assert.equal((await git(['rev-parse', branch])).trim(), inputs)
  assert.equal((await git(['rev-parse', 'refs/tlda/project/deck'])).trim(), sameInputs,
    'an unchanged full-input checkout still observes the latest source ancestry')
  writeFileSync(join(checkout, 'main.qmd'), `${text}\nNative follow-up.\n`)
  const next = await sync.editClusterSettled()
  assert.equal(next.status, 'SubmittedToBuildQueue')
  await git(['merge-base', '--is-ancestor', sameInputs, next.revision])
  assert.equal(await git(['show', `${next.buildTree}:chapter.qmd`]), '# Other chapter\n')
  const laterSource = (await git(['commit-tree', `${sameInputs}^{tree}`, '-p', sameInputs,
    '-m', `Later source publication\n\n${buildTreeMessageBody(equivalentInputs)}`])).trim()
  await git(['push', 'tlda', `${laterSource}:refs/tlda/source/deck`])
  const nativeHead = (await git(['rev-parse', 'HEAD'])).trim()
  assert.equal((await sync.headChanged(laterSource)).status, 'observed')
  assert.equal((await git(['rev-parse', 'HEAD'])).trim(), nativeHead, 'native follow-up history stays put')
  const resubmitted = await sync.editClusterSettled()
  assert.equal(resubmitted.status, 'SubmittedToBuildQueue')
  await git(['merge-base', '--is-ancestor', laterSource, resubmitted.revision])
  await git(['merge-base', '--is-ancestor', next.revision, resubmitted.revision])
  assert.equal(await git(['show', `${resubmitted.buildTree}:main.qmd`]), `${text}\nNative follow-up.\n`)

  // Different incoming inputs have NOT been incorporated by the author.
  // Do not manufacture accepted ancestry for that case.
  const env = { ...process.env, GIT_INDEX_FILE: join(checkout, '.git', 'unseen.index') }
  writeFileSync(join(checkout, 'new-style.txt'), 'body { color: purple; }\n')
  const newStyle = (await git(['hash-object', '-w', 'new-style.txt'])).trim()
  await git(['read-tree', equivalentInputs], { env })
  await git(['update-index', '--cacheinfo', `100644,${newStyle},assets/style.scss`], { env })
  const unseenInputs = (await git(['commit-tree', (await git(['write-tree'], { env })).trim(), '-p', equivalentInputs, '-m', 'Unseen native inputs'])).trim()
  const unseenSource = (await git(['commit-tree', `${laterSource}^{tree}`, '-p', laterSource, '-p', unseenInputs,
    '-m', `Different incoming inputs\n\n${buildTreeMessageBody(unseenInputs)}`])).trim()
  await git(['push', 'tlda', `${unseenSource}:refs/tlda/source/deck`])
  assert.equal((await sync.headChanged(unseenSource)).status, 'observed')
  const declinedAncestry = await sync.editClusterSettled()
  await assert.rejects(git(['merge-base', '--is-ancestor', unseenSource, declinedAncestry.revision]), error => error.code === 1)
  assert.equal((await git(['rev-parse', 'HEAD'])).trim(), nativeHead)
  const retainedInputs = parseBuildTreeTrailer(await git(['log', '-1', '--format=%B', declinedAncestry.revision]))
  assert.equal(await git(['show', `${retainedInputs}:assets/style.scss`]), 'body { color: black; }\n')
})

test('native settle cannot replace unknown accepted build inputs with its partial checkout', async t => {
  const { checkout, git, sync } = await setup(t, { namesBuildTree: false })
  const before = (await git(['rev-parse', 'HEAD'])).trim()
  writeFileSync(join(checkout, 'main.qmd'), `${original}\n`)
  await assert.rejects(sync.editClusterSettled(), /accepted source .* names no build tree/)
  assert.equal((await git(['rev-parse', 'HEAD'])).trim(), before)
  assert.match((await git(['status', '--porcelain'])).trim(), /main.qmd/)
})

test('a later browser save advances a clean native sibling checkpoint without losing history', async t => {
  const { checkout, git, sync, full, accepted } = await setup(t, { room: false })
  writeFileSync(join(checkout, 'main.qmd'), `${original}\nFirst browser edit.\n`)
  await git(['add', 'main.qmd'])
  const firstTree = (await git(['write-tree'])).trim()
  const native = (await git(['commit-tree', firstTree, '-p', full, '-m', 'Native checkpoint'])).trim()
  const equivalent = (await git(['commit-tree', firstTree, '-p', full, '-m', 'Accepted checkpoint'])).trim()
  await git(['reset', '--hard', native])
  writeFileSync(join(checkout, 'main.qmd'), `${original}\nSecond browser edit.\n`)
  await git(['add', 'main.qmd'])
  const inputs = (await git(['commit-tree', (await git(['write-tree'])).trim(), '-p', equivalent, '-m', 'Later browser inputs'])).trim()
  const blob = (await git(['rev-parse', `${inputs}:main.qmd`])).trim()
  await git(['read-tree', accepted])
  await git(['update-index', '--cacheinfo', `100644,${blob},main.qmd`])
  const source = (await git(['commit-tree', (await git(['write-tree'])).trim(), '-p', accepted,
    '-m', `Later source\n\n${buildTreeMessageBody(inputs)}`])).trim()
  await git(['reset', '--hard', native])
  await git(['push', 'tlda', `${source}:refs/tlda/source/deck`, `${inputs}:refs/tlda/build-tree/deck`])
  writeFileSync(join(checkout, 'assets/style.scss'), 'Unpublished writer text.\n')
  assert.equal((await sync.headChanged(source)).status, 'observed')
  assert.equal((await git(['rev-parse', 'HEAD'])).trim(), native)
  assert.match(await git(['diff', '--', 'assets/style.scss']), /Unpublished writer text/)
  writeFileSync(join(checkout, 'assets/style.scss'), 'body { color: black; }\n')
  assert.equal((await sync.headChanged(source)).status, 'advanced')
  await git(['merge-base', '--is-ancestor', native, 'HEAD'])
  await git(['merge-base', '--is-ancestor', inputs, 'HEAD'])
  assert.equal((await git(['rev-parse', 'HEAD^{tree}'])).trim(), (await git(['rev-parse', `${inputs}^{tree}`])).trim())
  assert.equal(await git(['show', 'HEAD:main.qmd']), `${original}\nSecond browser edit.\n`)
  assert.equal((await git(['status', '--porcelain'])).trim(), '')
})

test('native settle refuses when the accepted ref names no commit at all', async t => {
  const { checkout, git, sync } = await setup(t)
  // The ref the accepted build tree is read from can genuinely go away — this
  // file's own fetch path deletes it. Without a refusal the settle would fall
  // back to the room branch as build inputs and still report ok, which is the
  // exact substitution preserveAcceptedBuildTree exists to prevent.
  await git(['update-ref', '-d', 'refs/tlda/fetched/deck'])
  const before = (await git(['rev-parse', 'HEAD'])).trim()
  writeFileSync(join(checkout, 'main.qmd'), `${original}\n`)
  await assert.rejects(sync.editClusterSettled(), /refs\/tlda\/fetched\/deck resolves to no commit/)
  assert.equal((await git(['rev-parse', 'HEAD'])).trim(), before, 'a refused settle moves no ref')
  assert.match((await git(['status', '--porcelain'])).trim(), /main.qmd/, 'the edit is retained')
})
