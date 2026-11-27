// A `.closure` include that names a directory admits the files under it, at
// their own paths. It used to reach the revision writer as one tree entry,
// which `git update-index --cacheinfo 040000,<tree>,pkg` expands by joining
// names with no separator: `pkg/A.lean` became `pkgA.lean`, and an exclude
// inside the directory was ignored.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })).stdout

async function settle(t, files, { links = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-closure-dir-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout'), remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Closure test'])
  await git(checkout, ['config', 'user.email', 'closure@example.test'])
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(checkout, file)), { recursive: true })
    writeFileSync(join(checkout, file), content)
  }
  for (const [file, target] of Object.entries(links)) {
    mkdirSync(dirname(join(checkout, file)), { recursive: true })
    symlinkSync(target, join(checkout, file))
  }
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'note with a closure config'])
  await git(checkout, ['checkout', '-b', 'tlda/note'])
  const logged = []
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'note', daemonId: 'test', bindingId: 'note', remote,
    documentRoots: ['main.qmd'], mainFile: 'main.qmd', log: { info: line => logged.push(line), warn: line => logged.push(line) } })
  const result = await sync.editClusterSettled()
  assert.equal(result.status, 'SubmittedToBuildQueue', JSON.stringify(result))
  const tree = (await git(remote, ['ls-tree', '-r', result.revision])).trim().split('\n')
    .map(line => { const [meta, file] = line.split('\t'); return { mode: meta.split(' ')[0], file } })
  return { tree, files: tree.map(entry => entry.file).sort(), logged }
}

const note = { 'main.qmd': '# Note\n\nText.\n' }
const pkg = {
  'pkg/A.lean': 'def a := 1\n', 'pkg/sub/B.lean': 'def b := 2\n', 'pkg/sub/deep/C.lean': 'def c := 3\n',
  'lakefile.toml': 'name = "p"\n', 'loose.txt': 'nobody refers to me\n',
}

test('a directory include admits every file under it at its own path', async t => {
  const { files } = await settle(t, { ...note, ...pkg, '.closure': '!pkg\n!lakefile.toml\n' })
  assert.deepEqual(files, ['lakefile.toml', 'main.qmd', 'pkg/A.lean', 'pkg/sub/B.lean', 'pkg/sub/deep/C.lean'])
})

test('an exclude inside an included directory keeps its files out', async t => {
  const { files } = await settle(t, { ...note, ...pkg, 'pkg/skip/D.lean': 'def d := 4\n', '.closure': '!pkg\npkg/skip\n!lakefile.toml\n' })
  assert.deepEqual(files, ['lakefile.toml', 'main.qmd', 'pkg/A.lean', 'pkg/sub/B.lean', 'pkg/sub/deep/C.lean'])
})

test('a symlink inside an included directory is carried as the link, not followed', async t => {
  const { tree } = await settle(t, { ...note, ...pkg, 'elsewhere/E.lean': 'def e := 5\n', '.closure': '!pkg\n' },
    { links: { 'pkg/link.lean': '../elsewhere/E.lean' } })
  assert.deepEqual(tree.find(entry => entry.file === 'pkg/link.lean'), { mode: '120000', file: 'pkg/link.lean' })
  assert.ok(!tree.some(entry => entry.file === 'elsewhere/E.lean'), tree.map(entry => entry.file).join(', '))
})

test('a directory left empty by its excludes adds nothing and says so', async t => {
  const { files, logged } = await settle(t, { ...note, ...pkg, '.closure': '!pkg\npkg\n' })
  assert.deepEqual(files, ['main.qmd'])
  assert.ok(logged.some(line => /\.closure declares pkg a member/.test(line)), logged.join('\n'))
})

test('file includes are unchanged', async t => {
  const { files } = await settle(t, { ...note, ...pkg, '.closure': '!pkg/A.lean\n!pkg/sub/B.lean\n' })
  assert.deepEqual(files, ['main.qmd', 'pkg/A.lean', 'pkg/sub/B.lean'])
})

test('no closure config: the root alone', async t => {
  const { files } = await settle(t, { ...note, ...pkg })
  assert.deepEqual(files, ['main.qmd'])
})
