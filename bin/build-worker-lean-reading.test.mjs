import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
  const engine = spawnSync('/bin/sh', ['-c', 'command -v pdflatex'], { encoding: 'utf8' }).stdout.trim()
  assert.ok(engine.startsWith('/'), 'the full-render control requires pdflatex')
  const identity = spawnSync(engine, ['--version'], { encoding: 'utf8' })
  assert.equal(identity.status, 0, identity.stderr)
  t.diagnostic(engine + ' -> ' + realpathSync(engine) + ' · ' + identity.stdout.split('\n')[0])
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'pdflatex'), ['#!/bin/sh', '"$TEST_PDFLATEX" "$@"', 'status=$?',
    'echo "$status" >> "$TEST_TEX_EXITS"', 'exit "$status"', ''].join('\n'), { mode: 0o755 })
  const direct = getBuildReporter()
  t.after(async () => { setBuildReporter(direct); await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  await initProjectStore(dir)
  createProject({ name, mainFile: 'main.tex', format: 'svg' })
  await updateProject(name, { pages: 2 })
  const lifecycle = await sourceLifecycleStore(name), git = await lifecycle.gitRepository()
  const output = join(dir, name, 'output')
  mkdirSync(output, { recursive: true })
  const files = { 'assets/unrelated.bin': Buffer.alloc(65536), 'main.tex': paper, 'Local/A.lean': 'import Local.B\n', 'Local/B.lean': 'def n := 3\n' }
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
  let heldDvi = dvi
  async function push({ expected, omit = [], indexed = true, full = false }) {
    const previous = sourceRevision
    await accept(omit)
    const trace = join(dir, 'git-trace-' + seq), receipt = join(dir, 'io-' + seq)
    const worker = fork(new URL('./build-worker.mjs', import.meta.url), [], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      execArgv: ['--require', fileURLToPath(new URL('../test/fixtures/reader-worker-io.cjs', import.meta.url))],
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, TEST_PDFLATEX: engine, TEST_TEX_EXITS: join(dir, 'tex-' + seq), GIT_TRACE2_EVENT: trace, READER_IO_RECEIPT: receipt },
    })
    let logs = '', published = false, disposition, failure
    worker.stdout.on('data', chunk => { logs += chunk })
    worker.stderr.on('data', chunk => { logs += chunk })
    worker.on('message', async m => {
      if (m.t !== 'rpc') return
      try {
        let result = {}
        if (m.m === 'publishBuildInstance') {
          const [p, rev, occurrence, instance, reports, items] = m.a
          assert.deepEqual(items, full ? null : expected ? ['source', 'output'] : ['source'])
          assert.equal(reports.filter(r => r.method === 'finalizeBuildVersion').length, Number(expected))
          result = await publishBuildInstance(p, rev, occurrence, instance, reports, items ?? undefined, {})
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
    if (full) heldDvi = readFileSync(join(output, 'main.dvi'))
    else assert.deepEqual(readFileSync(join(output, 'main.dvi')), heldDvi)
    if (heldDvi === dvi) assert.equal(readFileSync(join(output, 'main-page-2.svg'), 'utf8'), '<svg>untouched</svg>')
    const io = JSON.parse(readFileSync(receipt))
    const archives = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(e => e.event === 'cmd_name' && e.name === 'archive').length
    const oldPaths = io.batches.flat().filter(record => !record.startsWith(buildTree + ':')).map(record => record.split(':')[1])
    const texLog = join(dir, 'tex-' + seq)
    const texExits = existsSync(texLog) ? readFileSync(texLog, 'utf8').trim().split('\n').map(Number) : []
    assert.equal(texExits.length > 0, full, 'only full renders invoke TeX')
    if (full) {
      assert.ok(texExits.every(exit => exit === 0), JSON.stringify(texExits))
      assert.equal(heldDvi[0], 247, 'published DVI starts with PRE')
    }
    t.diagnostic(`accept ${seq}: disposition=${disposition}, pdflatex exits=[${texExits}], archives=${archives}, staged asset=${io.asset}, old blobs=[${oldPaths}], reader DVI=${io.dvi}, SyncTeX=${io.synctex}, bytes=${io.bytes}`)
    await t.test('reader I/O at accept ' + seq, () => {
      assert.equal(archives, 0, 'no historical or current tree archive for membership')
      assert.equal(io.asset, 1, 'only the ordinary instance reads the unrelated asset')
      if (!full) {
        assert.equal(io.synctex, 0)
        assert.equal(io.dvi, Number(expected), 'one DVI verification per refresh')
      } else if (!indexed) {
        assert.deepEqual([io.synctex, io.dvi, io.bytes], [0, 0, 0], 'ordinary paper incurs no reader artifact I/O')
        const map = JSON.parse(readFileSync(join(output, 'main-source-map.json')))
        assert.deepEqual(Object.keys(map).sort(), ['labels', 'pages', 'publication'])
        assert.deepEqual(map.publication, { project: name, sourceRevision, input: buildTree, acceptSeq: seq,
          root: 'main.tex', target: 'main', roots: ['main.tex'], pages: 1 })
      }
      assert.ok(oldPaths.length <= 1 && oldPaths.every(p => p === path), 'only the removed companion needs a former blob')
    })
    const index = (await pageReading({ name, outDir: output }, 'main', 1))?.metadata
    if (indexed) {
      if (expected) assert.equal(index.revision, sourceRevision)
      assert.equal(index.entries[0].sha256, digest(files[path]))
    } else assert.equal(index, undefined)
    if (expected) {
      assert.equal(existsSync(join(output, 'main-page-1.svg')), false)
      if (heldDvi === dvi) assert.equal(readFileSync(join(dir, name, 'source/main.bbl'), 'utf8'), 'fixture bibliography')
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
  files['main.tex'] = ['\\documentclass{article}', '\\begin{document}', paper, '\\end{document}'].join('\n')
  await push({ expected: true, full: true, indexed: false })
  files[path] = author
  await push({ expected: true, full: true })
  files[path] = author.replace('by trivial', 'by exact True.intro')
  await push({ expected: true })
  // A companion's Lean check record alone is a reading change: the page's
  // status follows it with no TeX run. A record beside a companion that owns
  // no reading is not.
  const recordPath = path + '.lean-check.json'
  const record = sha256 => JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: path, sha256,
    checkedAt: '2026-11-26T00:00:00.000Z', ok: true, endpoints: [{ label: 'eq:step', name: 'keep', statement: 'True', axioms: [], sorry: false }] })
  const check = async () => (await pageReading({ name, outDir: output }, 'main', 1))?.metadata.entries[0].check
  assert.equal((await check()).status, 'not-checked')
  files[recordPath] = record(digest(files[path]))
  await push({ expected: true })
  // The fixture's block covers the named part "(step)" of its claim, so a
  // clean record for it is partial, naming that part (Dot's status rule).
  const checked = await check()
  assert.deepEqual([checked.status, checked.part, checked.admitted], ['partial', '(step)', false])
  files[recordPath] = record(digest('other companion bytes'))
  await push({ expected: true })
  assert.equal((await check()).status, 'stale')
  files['checks/main/unrelated.lean.lean-check.json'] = record(digest(files['checks/main/unrelated.lean']))
  await push({ expected: false })
})
