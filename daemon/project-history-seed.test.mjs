import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createShadowMirror, extractSeedTree, prepareProjectHistorySeed } from './shadow-mirror.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 120000 })

async function fixtureRepo(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.name', 'fixture'])
  await git(repo, ['config', 'user.email', 'fixture@example.test'])
  return { root, repo }
}

test('new-to-tlda link history uses the selected revision and document include graph', async () => {
  const { root, repo } = await fixtureRepo('tlda-project-history-')
  writeFileSync(join(repo, 'paper.tex'), '\\documentclass{article}\n\\input{section}\n')
  writeFileSync(join(repo, 'section.tex'), 'first\n')
  writeFileSync(join(repo, 'notes.txt'), 'unrelated\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial paper'])
  writeFileSync(join(repo, 'section.tex'), 'second\n')
  await git(repo, ['commit', '-am', 'revise included section'])
  const selected = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  writeFileSync(join(repo, 'notes.txt'), 'later unrelated\n')
  await git(repo, ['commit', '-am', 'later unrelated work'])

  const prepared = await prepareProjectHistorySeed({
    project: 'paper', sourceDir: repo, seedBranch: 'main', seedRevision: selected, documentRoots: ['paper.tex'], log: { info() {} },
  })
  assert.equal(prepared.empty, false)
  assert.equal(prepared.seed, selected)
  assert.deepEqual(prepared.members, ['paper.tex', 'section.tex'])

  assert.equal(Number((await git(prepared.repositoryDir, ['rev-list', '--count', prepared.head])).stdout.trim()), 2)
  assert.deepEqual((await git(prepared.repositoryDir, ['ls-tree', '-r', '--name-only', prepared.head])).stdout.trim().split('\n'), ['paper.tex', 'section.tex'])
  assert.equal((await git(prepared.repositoryDir, ['show', `${prepared.head}:section.tex`])).stdout, 'second\n')
  await prepared.cleanup()
})

test('QMD history preserves tracked execution inputs and drops rendered output', async () => {
  const { repo } = await fixtureRepo('tlda-qmd-history-')
  mkdirSync(join(repo, 'data'))
  writeFileSync(join(repo, 'lecture.qmd'), '```{r}\nread.csv("data/input.csv")\n```\n')
  writeFileSync(join(repo, 'data', 'input.csv'), 'x\n1\n')
  writeFileSync(join(repo, 'lecture.html'), 'stale render\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'course source'])

  const prepared = await prepareProjectHistorySeed({
    project: 'course', sourceDir: repo, documentRoots: ['lecture.qmd'], log: { info() {} },
  })

  assert.deepEqual(prepared.members, ['data/input.csv', 'lecture.qmd'])
  assert.deepEqual(
    (await git(prepared.repositoryDir, ['ls-tree', '-r', '--name-only', prepared.head])).stdout.trim().split('\n'),
    ['data/input.csv', 'lecture.qmd'],
  )
  await prepared.cleanup()
})

test('existing tlda shadow history takes precedence over ordinary Git seeding', async () => {
  const { root, repo } = await fixtureRepo('tlda-existing-shadow-')
  writeFileSync(join(repo, 'paper.tex'), 'paper\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'author history'])
  const shadow = (await git(repo, ['commit-tree', 'HEAD^{tree}', '-m', 'existing tlda version'])).stdout.trim()
  await git(repo, ['update-ref', 'refs/tlda/shadow/HEAD', shadow])

  const mirror = createShadowMirror({ getSourceDir: () => repo, log: { info() {}, warn() {} } })
  const prepared = await mirror.prepareHistorySeed({
    project: 'paper', sourceDir: repo, seedRevision: 'does-not-exist', documentRoots: ['missing.tex'],
  })
  assert.equal(prepared.repositoryDir, repo)
  assert.equal(prepared.head, shadow)
  await prepared.cleanup()
})

test('contained-history relink requires every server version in durable local refs', async () => {
  const { repo } = await fixtureRepo('tlda-contained-history-')
  writeFileSync(join(repo, 'paper.tex'), 'first\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'first'])
  const first = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  writeFileSync(join(repo, 'paper.tex'), 'second\n')
  await git(repo, ['commit', '-am', 'second'])
  const second = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()

  const mirror = createShadowMirror({ getSourceDir: () => repo, log: { info() {}, warn() {} } })
  assert.deepEqual(await mirror.containsCommits({ sourceDir: repo, hashes: [first, second] }), { ok: true, missing: [] })
  const absent = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  assert.deepEqual(await mirror.containsCommits({ sourceDir: repo, hashes: [first, absent] }), { ok: false, missing: [absent] })
})

async function deckHistory(prefix) {
  const { root, repo } = await fixtureRepo(prefix)
  mkdirSync(join(repo, 'data'))
  writeFileSync(join(repo, 'deck.qmd'), '```{r}\nread.csv("data/input.csv")\n```\n')
  writeFileSync(join(repo, 'data', 'input.csv'), 'x\n1\n')
  writeFileSync(join(repo, 'other.txt'), 'unrelated\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'first'])
  writeFileSync(join(repo, 'data', 'input.csv'), 'x\n2\n')
  await git(repo, ['commit', '-am', 'second'])
  return { root, repo }
}

test('seeding writes no tar file: the tree is piped from git archive into tar', async () => {
  const { repo } = await deckHistory('tlda-seed-streams-')
  const prepared = await prepareProjectHistorySeed({ project: 'deck', sourceDir: repo, documentRoots: ['deck.qmd'], log: { info() {} } })
  const workDir = dirname(prepared.repositoryDir)
  const leftovers = readdirSync(workDir).filter(name => /\.tar$/.test(name))
  await prepared.cleanup()
  assert.deepEqual(leftovers, [], 'no archive file is kept beside the tree')
})

test('the seeded history stands alone: no borrowed objects, and complete once the source checkout is gone', async () => {
  const { root, repo } = await deckHistory('tlda-seed-standalone-')
  const prepared = await prepareProjectHistorySeed({ project: 'deck', sourceDir: repo, documentRoots: ['deck.qmd'], log: { info() {} } })
  assert.equal(existsSync(join(prepared.repositoryDir, '.git', 'objects', 'info', 'alternates')), false, 'no alternates point at the source clone')
  rmSync(root, { recursive: true, force: true })
  assert.equal(existsSync(repo), false, 'the source checkout is gone')
  // Every object the head needs is still here: a missing one is an error.
  await git(prepared.repositoryDir, ['rev-list', '--objects', '--missing=error', prepared.head])
  assert.equal((await git(prepared.repositoryDir, ['show', `${prepared.head}:data/input.csv`])).stdout, 'x\n2\n')
  await prepared.cleanup()
})

test('when tar fails, the error names tar, not the git archive it cut off', async () => {
  const { root, repo } = await deckHistory('tlda-seed-tar-fails-')
  const seed = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  await assert.rejects(
    extractSeedTree({ sourceDir: repo, seed, treeDir: join(root, 'does', 'not', 'exist') }),
    error => /tar -x/.test(error.message) && !/git archive .* exited/.test(error.message),
  )
})

test('archive extraction progresses while the daemon event loop is occupied', async t => {
  const { root, repo } = await fixtureRepo('tlda-seed-native-pipe-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const content = Buffer.alloc(8 * 1024 * 1024, 97)
  writeFileSync(join(repo, 'input.bin'), content)
  writeFileSync(join(repo, 'z-done.txt'), 'complete\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'execution input'])
  const seed = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  const treeDir = join(root, 'tree')
  mkdirSync(treeDir)

  const extraction = extractSeedTree({ sourceDir: repo, seed, treeDir, timeout: 10000 })
  // The parent cannot pump a JavaScript stream while occupied. Native children
  // must still move the bytes; the last entry proves tar passed the large one.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500)
  const finishedWhileOccupied = existsSync(join(treeDir, 'z-done.txt'))
  await extraction
  assert.equal(finishedWhileOccupied, true, 'tar must not wait for the daemon to forward archive bytes')
  assert.deepEqual(readFileSync(join(treeDir, 'input.bin')), content)
})
