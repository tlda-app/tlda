// An executor workspace fetched two deep, by name, reads what a full-history
// workspace reads: the same render-relevance answer, the same build tree and
// manifest, the same changed-file count.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { run } from './build-executor-run.mjs'
import { fetchJobRevision, gitObjectBytes } from './executor-revision-fetch.mjs'
import { createSourceLifecycleStore } from './source-lifecycle.mjs'
import { createSourceGitStore } from './source-git-store.mjs'
import { closeProjectStore, initProjectStore } from './project-store.mjs'
import { refreshReadingMaps } from './lean-reading-refresh.mjs'
import { renderRelevance } from '../../bin/build-worker.mjs'

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
const git = (gitDir, args, input) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env, ...(input != null ? { input } : {}) }).trim()

// A server git shaped like tlda's: each revision is a merge of the previous
// revision and its build tree, and names the build tree in its trailer.
function serverHistory(root, count) {
  const dir = join(root, 'server.git')
  execFileSync('git', ['init', '--bare', '--quiet', dir])
  const files = { 'paper.tex': 'the paper\n', 'section.tex': 'a section\n', 'notes.md': 'notes\n', 'big.dat': 'history\n'.repeat(4000) }
  const tree = () => git(dir, ['mktree'], Object.entries(files)
    .map(([path, content]) => `100644 blob ${git(dir, ['hash-object', '-w', '--stdin'], content)}\t${path}\n`).join(''))
  const revisions = [], buildTrees = []
  for (let i = 1; i <= count; i++) {
    files['big.dat'] = `revision ${i}\n`.repeat(4000)
    if (i === 7) files['section.tex'] = 'a section, edited\n'
    if (i === count) files['notes.md'] = 'notes, edited\n'
    const t = tree()
    const buildTree = git(dir, ['commit-tree', t, ...(buildTrees.length ? ['-p', buildTrees.at(-1)] : []), '-m', `build tree ${i}`])
    const revision = git(dir, ['commit-tree', t, ...(revisions.length ? ['-p', revisions.at(-1)] : []), '-p', buildTree,
      '-m', `revision ${i}\n\nTlda-Build-Tree: ${buildTree}`])
    buildTrees.push(buildTree); revisions.push(revision)
  }
  git(dir, ['update-ref', 'refs/tlda/source/paper', revisions[count - 3]])
  // A stale proposal on an unrelated tree: no build reads it.
  files['stale.dat'] = 'an old proposal\n'.repeat(20000)
  const stale = git(dir, ['commit-tree', tree(), '-m', 'stale proposal'])
  delete files['stale.dat']
  git(dir, ['update-ref', 'refs/tlda/proposals/paper/old', stale])
  return { dir, url: pathToFileURL(dir).toString(), revisions, buildTrees }
}

// The fetch materializeRevision did before: every ref and the revision, whole history.
async function fullFetch(gitDir, remote, job) {
  execFileSync('git', ['init', '--bare', '--quiet', gitDir])
  await run('git', ['--git-dir', gitDir, 'fetch', '--quiet', remote, '+refs/tlda/*:refs/tlda/*'])
  await run('git', ['--git-dir', gitDir, 'fetch', '--quiet', remote, `+${job.sourceRevision}:refs/tlda/executor-building/${job.name}`])
}

function project(root) {
  mkdirSync(join(root, 'paper', 'output'), { recursive: true })
  writeFileSync(join(root, 'paper', 'project.json'), JSON.stringify({
    name: 'paper', format: 'svg', pages: 4, mainFile: 'paper.tex', documentRoots: ['paper.tex'],
  }))
  writeFileSync(join(root, 'paper', 'output', 'relevant-files.json'), JSON.stringify({ files: ['paper.tex', 'section.tex'] }))
  return join(root, 'paper', '.source-lifecycle', 'git')
}

async function relevanceIn(root, job) {
  await initProjectStore(root)
  try {
    const lifecycle = createSourceLifecycleStore({ root: join(root, 'paper', '.source-lifecycle'), project: 'paper' })
    const { skip, reason, changedFiles, scopeChangedFiles } = await renderRelevance(job, lifecycle)
    return { skip, reason, changedFiles, scopeChangedFiles }
  } finally {
    await closeProjectStore()
  }
}

test('a workspace fetched two deep by name builds from the same inputs as a full-history one, for scope heads far back', async t => {
  const root = mkdtempSync(join(tmpdir(), 'executor-shallow-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const server = serverHistory(root, 14)
  git(server.dir, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
  const at = n => server.revisions[n - 1]
  // The last successful build is revision 5, nine revisions back and older
  // than any fixed depth reaches; the revision building is 14.
  const job = { t: 'build', kind: 'build', name: 'paper', sourceRevision: at(14), acceptSeq: 14, buildTree: server.buildTrees[13],
    scopeHeads: { publishedHead: at(13), scopeHead: at(5), successfulBuildHead: at(5) } }

  const fullRoot = join(root, 'full'), shallowRoot = join(root, 'shallow')
  const fullGit = project(fullRoot), shallowGit = project(shallowRoot)
  await fullFetch(fullGit, server.url, job)
  const { reset } = await fetchJobRevision({ gitDir: shallowGit, remote: server.url, job, run })
  assert.equal(reset, null)

  // It is shallow: the first revisions are not here, and the git is smaller.
  const has = (gitDir, sha) => { try { return git(gitDir, ['cat-file', '-t', sha]) === 'commit' } catch { return false } }
  assert.ok(existsSync(join(shallowGit, 'shallow')))
  assert.equal(has(shallowGit, at(1)), false)
  assert.equal(has(fullGit, at(1)), true)
  assert.equal(has(shallowGit, git(server.dir, ['rev-parse', 'refs/tlda/proposals/paper/old'])), false, 'a proposal no build reads is not fetched')
  assert.equal(git(shallowGit, ['rev-parse', 'refs/tlda/source/paper']), at(12))
  const [fullBytes, shallowBytes] = [await gitObjectBytes(fullGit, run), await gitObjectBytes(shallowGit, run)]
  t.diagnostic(`full ${fullBytes} bytes, shallow ${shallowBytes} bytes`)
  assert.ok(shallowBytes < fullBytes / 2, `${shallowBytes} < ${fullBytes} / 2`)

  // The same render-relevance answer, which diffs against the far scope heads.
  const full = await relevanceIn(fullRoot, job)
  assert.deepEqual(await relevanceIn(shallowRoot, job), full)
  assert.deepEqual(full.changedFiles.sort(), ['big.dat', 'notes.md'])
  assert.deepEqual(full.scopeChangedFiles.sort(), ['big.dat', 'notes.md', 'section.tex'])

  // The same build tree, manifest, and changed-file count (revision^..revision).
  const manifest = gitDir => createSourceGitStore({ gitDir }).readManifest(job.buildTree)
  assert.deepEqual(await manifest(shallowGit), await manifest(fullGit))
  const changed = gitDir => git(gitDir, ['diff', '--name-only', `${job.sourceRevision}^`, job.sourceRevision])
  assert.equal(changed(shallowGit), changed(fullGit))

  // Control: the revision alone, two deep, does not reach the scope heads, and
  // render relevance refuses rather than widening.
  const bareRoot = join(root, 'revision-only')
  await fetchJobRevision({ gitDir: project(bareRoot), remote: server.url, job: { ...job, scopeHeads: undefined }, run })
  await assert.rejects(relevanceIn(bareRoot, job), /refusing a whole-project fallback/)
})

test('an old revision with no ref on it, fetched two deep by SHA, carries its build tree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'executor-shallow-old-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const server = serverHistory(root, 14)
  git(server.dir, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
  const old = server.revisions[2]
  const gitDir = join(root, 'ws', '.source-lifecycle', 'git')
  await fetchJobRevision({ gitDir, remote: server.url, run, job: { name: 'paper', sourceRevision: old, buildTree: server.buildTrees[2] } })
  assert.equal(git(gitDir, ['rev-parse', `${old}^2`]), server.buildTrees[2])
  assert.equal(git(gitDir, ['rev-parse', `${server.buildTrees[2]}^{tree}`]), git(server.dir, ['rev-parse', `${server.buildTrees[2]}^{tree}`]))
})

test('a revision git over its bound is fetched afresh, and still holds every named commit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'executor-shallow-bound-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const server = serverHistory(root, 6)
  git(server.dir, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
  const gitDir = join(root, 'ws', '.source-lifecycle', 'git')
  await fullFetch(gitDir, server.url, { name: 'paper', sourceRevision: server.revisions[5] })
  const before = await gitObjectBytes(gitDir, run)
  const job = { name: 'paper', sourceRevision: server.revisions[5], scopeHeads: { scopeHead: server.revisions[1] } }
  assert.equal((await fetchJobRevision({ gitDir, remote: server.url, job, run, boundBytes: before * 10 })).reset, null, 'under the bound: kept')
  const { reset } = await fetchJobRevision({ gitDir, remote: server.url, job, run, boundBytes: 1 })
  assert.ok(reset >= before, 'over the bound: reset, reporting what it held')
  assert.ok(existsSync(join(gitDir, 'shallow')))
  for (const sha of [server.revisions[5], server.revisions[1]]) assert.equal(git(gitDir, ['cat-file', '-t', sha]), 'commit')
  // A fresh fetch larger than the bound does not refetch on every build: the
  // floor is twice the fresh size.
  assert.equal((await fetchJobRevision({ gitDir, remote: server.url, job, run, boundBytes: 1 })).reset, null, 'fresh and over the bound: kept')
})

test('a reading map whose recorded input is not in the git is not reusable, rather than failing the build', async t => {
  const root = mkdtempSync(join(tmpdir(), 'executor-shallow-reading-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const gitDir = join(root, 'git')
  execFileSync('git', ['init', '--bare', '--quiet', gitDir])
  const store = createSourceGitStore({ gitDir })
  const buildTree = await store.acceptRevision({ project: 'paper', parent: null, files: [{ path: 'main.tex', content: 'x\n' }], message: 'build tree' })
  const dir = join(root, 'instance')
  mkdirSync(join(dir, 'source'), { recursive: true })
  mkdirSync(join(dir, 'output'), { recursive: true })
  writeFileSync(join(dir, 'source', 'main.tex'), 'x\n')
  const dvi = Buffer.from('geometry')
  writeFileSync(join(dir, 'output', 'main.dvi'), dvi)
  const mapWith = input => writeFileSync(join(dir, 'output', 'main-source-map.json'), JSON.stringify({
    leanReading: { pages: {} }, labels: [], pages: {},
    geometry: { project: 'paper', root: 'main.tex', target: 'main', input, revision: input, dvi: createHash('sha256').update(dvi).digest('hex') },
  }))
  const msg = { name: 'paper', buildTree, sourceRevision: buildTree, acceptSeq: 2 }
  const projectRecord = { name: 'paper', format: 'svg', mainFile: 'main.tex' }
  mapWith('0123456789abcdef0123456789abcdef01234567')
  assert.equal(await refreshReadingMaps(projectRecord, msg, store, dir, null, new Map()), false)
  // Control: the same map naming a present input gets past the check to the diff.
  mapWith(buildTree)
  await assert.doesNotReject(refreshReadingMaps(projectRecord, msg, store, dir, null, new Map()))
})
