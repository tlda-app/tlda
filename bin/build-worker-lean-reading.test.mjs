import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore, updateProject } from '../server/lib/project-store.mjs'
import { publishBuildInstance } from '../server/lib/build-dispatch.mjs'
import { getBuildReporter, setBuildReporter } from '../server/lib/build-runner.mjs'
import { commitSnapshot } from '../server/lib/shadow-repo.mjs'
import { pageReading } from '../server/lib/lean-reading.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const paper = '\\begin{equation}\\label{eq:step}x=x\\end{equation}\nThe terms agree.\n'
const path = 'checks/main/lemma_Zd.lean'
const author = 'import Local.A\n-- ---- \\ref{eq:step} (step) ----\n-- > The terms agree.\nlemma keep : True := by trivial\n'
const dvi = Buffer.from('fixture geometry')
const name = 'reader-fixture'

test('ordinary accepted worker publishes and versions only admitted reading changes, reusing the paper', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-reader-worker-'))
  const direct = getBuildReporter()
  t.after(async () => { setBuildReporter(direct); await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  await initProjectStore(dir)
  createProject({ name, mainFile: 'main.tex', format: 'svg' })
  await updateProject(name, { pages: 2 })
  const lifecycle = await sourceLifecycleStore(name), git = await lifecycle.gitRepository()
  const output = join(dir, name, 'output')
  mkdirSync(output, { recursive: true })
  const files = { 'main.tex': paper, 'Local/A.lean': 'import Local.B\n', 'Local/B.lean': 'def n := 3\n' }
  let sourceRevision = null, buildTree = null, seq = 0
  async function accept(omit = []) {
    const entries = Object.entries(files).map(([path, content]) => ({ path, content }))
    buildTree = await git.acceptRevision({ project: name, parent: buildTree, files: entries, message: 'frozen inputs' })
    sourceRevision = await git.acceptRevision({ project: name, parent: sourceRevision, files: entries.filter(f => !omit.includes(f.path)),
      message: 'Accepted fixture\n\nTlda-Build-Tree: ' + buildTree })
    lifecycle.recordRevisionAdmission(name, sourceRevision, ++seq)
  }
  await accept()
  await git.advanceHead(name, sourceRevision, null)
  const source = join(dir, name, 'source')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'main.tex'), paper)
  await commitSnapshot(name, sourceRevision, { forceEmpty: true, snapshotSourceDir: source })
  setBuildReporter({ ...direct, writeSentinel: async () => ({ skipped: false }), emitGlobalEvent() {} })
  const geometry = { project: name, root: 'main.tex', target: 'main', revision: sourceRevision, input: buildTree, dvi: digest(dvi) }
  for (const [file, body] of Object.entries({
    'main.dvi': dvi, 'main.synctex.gz': 'fixture positions', 'main.bbl': 'fixture bibliography', 'build.stamp': '1',
    'main-source-map.json': JSON.stringify({ geometry, labels: [{ label: 'eq:step', page: 1, yTop: 3, anchor: 'eq.1' }], pages: { 1: [{file:'main.tex', line:2, y:23}] } }),
    'relevant-files.json': JSON.stringify({ files: ['main.tex'] }), 'main-page-2.svg': '<svg>untouched</svg>',
  })) writeFileSync(join(output, file), body)
  let successfulBuildHead = sourceRevision
  let lastVersion = null
  async function push({ expected, omit = [], indexed = true }) {
    const previous = sourceRevision
    await accept(omit)
    const worker = fork(new URL('./build-worker.mjs', import.meta.url), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    let logs = '', published = false, disposition, failure
    worker.stdout.on('data', chunk => { logs += chunk })
    worker.stderr.on('data', chunk => { logs += chunk })
    worker.on('message', async m => {
      if (m.t !== 'rpc') return
      try {
        let result = {}
        if (m.m === 'publishBuildInstance') {
          const [p, rev, occurrence, instance, reports, items] = m.a
          assert.deepEqual(items, expected ? ['source', 'output'] : ['source'])
          assert.equal(reports.filter(r => r.method === 'finalizeBuildVersion').length, Number(expected))
          result = await publishBuildInstance(p, rev, occurrence, instance, reports, items, {})
          assert.equal(result.published, true)
          published = true
        }
        if (m.m === 'recordBuildResult') disposition = m.a[3]
        worker.send({ t: 'rpc-result', id: m.id, ok: true, result })
      } catch (err) {
        failure ??= err
        worker.send({ t: 'rpc-result', id: m.id, ok: false, error: err.message })
      }
    })
    worker.send({ t: 'build', kind: 'build', projectsDir: dir, name, sourceRevision, acceptSeq: seq, buildTree,
      scopeHeads: { publishedHead: previous, scopeHead: previous, successfulBuildHead } })
    const code = await new Promise(resolve => worker.once('exit', resolve))
    if (failure) throw failure
    assert.equal(code, 0, logs)
    assert.ok(published, logs)
    assert.equal(disposition, expected ? 'built' : 'not_required')
    assert.equal(await git.head(name), sourceRevision)
    assert.deepEqual(readFileSync(join(output, 'main.dvi')), dvi)
    assert.equal(readFileSync(join(output, 'main-page-2.svg'), 'utf8'), '<svg>untouched</svg>')
    const index = (await pageReading({ name, outDir: output }, 'main', 1))?.metadata
    if (indexed) {
      if (expected) assert.equal(index.revision, sourceRevision)
      assert.equal(index.entries[0].sha256, digest(files[path]))
    } else assert.equal(index, undefined)
    if (expected) {
      assert.equal(existsSync(join(output, 'main-page-1.svg')), false)
      assert.equal(readFileSync(join(dir, name, 'source/main.bbl'), 'utf8'), 'fixture bibliography')
      const version = lifecycle.listRevisionLifecycles(name).find(row => row.sourceRevision === sourceRevision)?.version
      assert.equal(version?.state, 'versioned')
      assert.notEqual(version.result.shadowVersion, lastVersion)
      lastVersion = version.result.shadowVersion
      successfulBuildHead = sourceRevision
    }
  }
  files[path] = author
  await push({ expected: true })
  writeFileSync(join(output, 'main-page-1.svg'), '<svg>prior entry</svg>')
  files[path] = author.replace('by trivial', 'by exact True.intro')
  await push({ expected: true })
  files['Local/B.lean'] = 'def n := 4\n'
  await push({ expected: true })
  files['checks/main/unrelated.lean'] = '-- no owned label\n'
  await push({ expected: false })
  files['Local/Unused.lean'] = 'def other := 1\n'
  await push({ expected: false })
  files['.closure'] = path + '\n'
  await push({ expected: true, omit: [path], indexed: false })
  delete files['.closure']
  await push({ expected: true })
  delete files[path]
  await push({ expected: true, indexed: false })
})
