import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { execFileSync } from 'node:child_process'

import { DocHistoryStore } from './doc-history-store.mjs'
import { indexShadowCommit } from './doc-history-index.mjs'
import { ProjectFilesStoreClient } from './project-files-store-client.mjs'
import {
  closeProjectStore,
  checkpointProjectPartWritebackOffloop,
  createProject,
  deleteProject,
  initProjectStore,
  listProjects,
  readProjectMeta,
  readProject,
  readClientSourceManifest,
  updateProject,
  updateClientSourceManifest,
} from './project-store.mjs'

// The document search reads a project's documents from the document index,
// fed from a commit of its files as a build's shadow commit is. Each project's
// source tree is committed as it stands and indexed through the real feeder.
async function indexSources(root, names) {
  const docHistoryPath = join(root, '..', 'doc-history.db')
  const store = new DocHistoryStore(docHistoryPath)
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  try {
    for (const name of names) {
      const repoDir = join(root, name, 'source')
      execFileSync('git', ['init', '-q'], { cwd: repoDir })
      execFileSync('git', ['add', '-A'], { cwd: repoDir })
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'build'], { cwd: repoDir, env })
      await indexShadowCommit({ project: name, repoDir, store })
    }
  } finally {
    store.close()
  }
  return docHistoryPath
}

test('project files worker preserves migration, ordering, atomic replace, and loop responsiveness', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-project-files-worker-'))
  const root = join(tempRoot, 'projects')
  const projectDir = join(root, 'legacy')
  const outputDir = join(projectDir, 'output')
  const sourceDir = join(projectDir, 'source')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(projectDir, '.source-lifecycle'), { recursive: true })
  mkdirSync(outputDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  writeFileSync(join(projectDir, 'project.json'), JSON.stringify({
    name: 'legacy',
    title: 'Legacy Search',
    mainFile: 'main.tex',
    clientSourceManifest: ['z.tex', './a.tex', 'z.tex'],
    parentProject: 'retired-wrapper',
  }))
  writeFileSync(join(outputDir, 'search-index.json'), JSON.stringify([{
    page: 1,
    label: 'Legacy Search',
    text: 'This rendered-only phrase must not be searchable.',
  }]))
  writeFileSync(join(sourceDir, 'z.tex'), String.raw`The source contains \int spectral banana calculus.`)

  const client = new ProjectFilesStoreClient(root)
  try {
    await client.ready()
    assert.deepEqual(await client.read('legacy'), ['a.tex', 'z.tex'])
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(projectDir, 'project.json'), 'utf8')), 'clientSourceManifest'), false)
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(projectDir, 'project.json'), 'utf8')), 'parentProject'), false)

    await assert.rejects(client.replace('legacy', ['next.tex', 'next.tex']))
    assert.deepEqual(await client.read('legacy'), ['a.tex', 'z.tex'])

    const docHistoryPath = await indexSources(root, ['legacy'])
    const searchRows = await client.searchContent(String.raw`\int spectral banana calculus`, { currentProject: 'legacy', docHistoryPath })
    assert.equal(searchRows.length, 1)
    assert.equal(searchRows[0].type, 'document_content')
    assert.equal(searchRows[0].project, 'legacy')
    assert.equal(searchRows[0].sourceKind, 'source')
    assert.equal((await client.searchContent('rendered-only phrase', { docHistoryPath })).length, 0)

    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 1)
    const paths = Array.from({ length: 10_000 }, (_, index) => `chapters/${String(index).padStart(5, '0')}.tex`)
    const started = performance.now()
    await client.replace('legacy', paths)
    const replaceMs = performance.now() - started
    clearInterval(timer)
    assert.equal((await client.read('legacy')).length, paths.length)
    assert.ok(ticks > 0, `main loop did not tick during ${replaceMs.toFixed(1)}ms replace`)
    console.log(`project-files off-loop proof: replace=${replaceMs.toFixed(1)}ms ticks=${ticks}`)
  } finally {
    await client.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('deleteProject clears its manifest through replace(project, [])', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-project-files-delete-'))
  const root = join(tempRoot, 'projects')
  try {
    await initProjectStore(root)
    createProject({ name: 'paper', title: 'Paper' })
    await updateClientSourceManifest('paper', ['main.tex'])
    await deleteProject('paper')
    createProject({ name: 'paper', title: 'Paper' })
    assert.deepEqual(await readClientSourceManifest('paper'), [])
  } finally {
    await closeProjectStore()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('createProject preserves files written before project metadata exists', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-project-preexisting-files-'))
  const root = join(tempRoot, 'projects')
  try {
    await initProjectStore(root)
    const recordings = join(root, 'course', 'recordings')
    mkdirSync(recordings, { recursive: true })
    writeFileSync(join(recordings, 'lecture.json'), '{"id":"lecture"}\n')

    createProject({ name: 'course', title: 'Course', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })

    assert.deepEqual((await readProject('course')).documentRoots, [{ path: 'index.qmd', format: 'qmd' }])
    assert.equal(readFileSync(join(recordings, 'lecture.json'), 'utf8'), '{"id":"lecture"}\n')
  } finally {
    await closeProjectStore()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('project metadata reads and updates run through the project files worker', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-project-metadata-worker-'))
  const root = join(tempRoot, 'projects')
  try {
    await initProjectStore(root)
    createProject({ name: 'paper', title: 'Paper' })
    writeFileSync(join(root, 'paper', 'sync-snapshot.json'), '{}')
    const checkpoint = await checkpointProjectPartWritebackOffloop({
      filePath: join(root, 'paper', 'source', 'parts', 'note.md'),
      content: '# Note\n',
    })
    assert.equal(checkpoint.ok, true)
    assert.equal(readFileSync(join(root, 'paper', 'source', 'parts', 'note.md'), 'utf8'), '# Note\n')
    assert.equal((await readProject('paper')).title, 'Paper')
    assert.deepEqual((await listProjects()).map(project => project.name), ['paper'])
    assert.match((await readProjectMeta()).paper.lastAnnotated, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal((await updateProject('paper', { title: 'Revised' })).title, 'Revised')
    assert.equal(Object.hasOwn(await updateProject('paper', { parentProject: 'retired-wrapper' }), 'parentProject'), false)
    assert.equal((await readProject('paper')).title, 'Revised')
  } finally {
    await closeProjectStore()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('document content search obeys since/before on the timestamp its rows carry', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-document-search-bound-'))
  const root = join(tempRoot, 'projects')
  const write = (name, lastBuild) => {
    mkdirSync(join(root, name, 'source'), { recursive: true })
    mkdirSync(join(root, name, '.source-lifecycle'), { recursive: true })
    writeFileSync(join(root, name, 'project.json'), JSON.stringify({ name, title: name, lastBuild }))
    writeFileSync(join(root, name, 'source', 'main.tex'), 'quartolinkgroups appears in both projects')
  }
  write('recent', '2026-08-27T00:00:00.000Z')
  write('ancient', '2026-08-09T00:00:00.000Z')
  const docHistoryPath = await indexSources(root, ['recent', 'ancient'])
  const client = new ProjectFilesStoreClient(root)
  try {
    await client.ready()
    const names = (rows) => rows.map(row => row.project).sort()
    // Unbounded first: the control. Without it a bounded empty result proves nothing.
    assert.deepEqual(names(await client.searchContent('quartolinkgroups', { docHistoryPath })), ['ancient', 'recent'])
    assert.deepEqual(names(await client.searchContent('quartolinkgroups', { since: '2026-08-26T00:00:00.000Z', docHistoryPath })), ['recent'])
    assert.deepEqual(names(await client.searchContent('quartolinkgroups', { before: '2026-08-26T00:00:00.000Z', docHistoryPath })), ['ancient'])
    assert.deepEqual(names(await client.searchContent('quartolinkgroups', {
      docHistoryPath,
      since: '2026-08-01T00:00:00.000Z',
      before: '2026-08-26T00:00:00.000Z',
    })), ['ancient'])
  } finally {
    await client.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('document content search covers linked projects, not every volume dir', async () => {
  // The searchable set is the linked projects: a revision store and published
  // source. A cruft dir with a readable project.json and matching source but
  // no revision store contributes nothing, even when the index holds its text.
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-document-search-manifest-'))
  const root = join(tempRoot, 'projects')
  const write = (name, linked) => {
    mkdirSync(join(root, name, 'source'), { recursive: true })
    if (linked) mkdirSync(join(root, name, '.source-lifecycle'), { recursive: true })
    writeFileSync(join(root, name, 'project.json'), JSON.stringify({ name, title: name }))
    writeFileSync(join(root, name, 'source', 'main.tex'), 'manifestloopneedle appears in tracked and cruft alike')
  }
  write('tracked', true)
  write('cruft-unmanifested', false)
  const docHistoryPath = await indexSources(root, ['tracked', 'cruft-unmanifested'])
  const client = new ProjectFilesStoreClient(root)
  try {
    await client.ready()
    const listed = (await client.listProjects()).map(p => p.name).sort()
    assert.deepEqual(listed, ['cruft-unmanifested', 'tracked'], 'the cruft dir exists on the volume')
    const rows = await client.searchContent('manifestloopneedle', { docHistoryPath })
    assert.deepEqual(rows.map(row => row.project).sort(), ['tracked'], 'only the linked project contributes rows')
    assert.equal(rows[0].line, 1, 'a hit is a place: the line its passage starts on')
  } finally {
    await client.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('document associations mix primary, materialized, and daemon-fed shared text', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-document-associations-'))
  const root = join(tempRoot, 'projects')
  const sourceDir = join(root, 'paper', 'source')
  try {
    mkdirSync(join(sourceDir, '.tlda'), { recursive: true })
    mkdirSync(join(sourceDir, 'parts'), { recursive: true })
    writeFileSync(join(root, 'paper', 'project.json'), JSON.stringify({ name: 'paper', title: 'Paper' }))
    writeFileSync(join(sourceDir, 'main.tex'), 'spectral operator eigenvalue compact resolvent hilbert space')
    writeFileSync(join(sourceDir, 'parts', 'note.md'), 'spectral operator eigenvalue perturbation resolvent hilbert space')
    writeFileSync(join(sourceDir, '.tlda', 'parts.json'), JSON.stringify({
      parts: [{ id: 'part-1', path: 'parts/note.md' }],
    }))
    const client = new ProjectFilesStoreClient(root)
    try {
      await client.ready()
      await client.replace('paper', ['main.tex'])
      const associations = await client.documentAssociations('paper', [
        { id: 'primary', kind: 'primary' },
        { id: 'materialized', kind: 'materialized', path: 'parts/note.html' },
        { id: 'shared', kind: 'shared', text: 'spectral operator eigenvalue theorem resolvent hilbert space' },
        { id: 'noise', kind: 'shared', text: 'tomato garden compost watering vegetable seedlings' },
      ])
      assert.ok(associations.length > 0)
      assert.ok(associations.some(edge => [edge.source, edge.target].includes('primary')))
      assert.ok(associations.some(edge => [edge.source, edge.target].includes('materialized')))
      assert.ok(associations.some(edge => [edge.source, edge.target].includes('shared')))
      assert.ok(associations.every(edge => edge.source !== 'noise' && edge.target !== 'noise'))
      assert.ok(associations.every(edge => edge.weight >= 0.15 && edge.weight <= 1))
    } finally {
      await client.close()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('readProject and listProjects do not queue behind searchContent or documentAssociations, and single-doc associations skip source walks', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-project-metadata-isolation-'))
  const root = join(tempRoot, 'projects')
  const sourceDir = join(root, 'paper', 'source')
  try {
    mkdirSync(join(root, 'paper', '.source-lifecycle'), { recursive: true })
    mkdirSync(join(sourceDir, '_output'), { recursive: true })
    mkdirSync(join(sourceDir, '_extensions'), { recursive: true })
    writeFileSync(join(root, 'paper', 'project.json'), JSON.stringify({ name: 'paper', title: 'Paper' }))
    writeFileSync(join(sourceDir, 'main.qmd'), 'estimator variance sample size power allocation ')
    writeFileSync(join(sourceDir, '_output', 'rendered.html'), 'outputonlyneedle should be skipped by SOURCE_SKIP_DIR')
    writeFileSync(join(sourceDir, '_extensions', 'template.html'), 'extensiononlyneedle should be skipped by SOURCE_SKIP_DIR')
    const docHistoryPath = await indexSources(root, ['paper'])
    const client = new ProjectFilesStoreClient(root)
    try {
      await client.ready()
      assert.equal((await client.searchContent('estimator variance', { docHistoryPath })).length, 1, 'control: the source text is found')
      assert.deepEqual(await client.searchContent('outputonlyneedle', { docHistoryPath }), [])
      assert.deepEqual(await client.searchContent('extensiononlyneedle', { docHistoryPath }), [])
      assert.deepEqual(await client.documentAssociations('paper', [{ id: 'primary', kind: 'primary' }]), [])

      const heavyShared = Array.from({ length: 12 }, (_, idx) => ({
        id: `doc-${idx}`,
        kind: 'shared',
        text: 'spectral operator eigenvalue compact resolvent hilbert space perturbation '.repeat(3000),
      }))
      const assocPromise = client.documentAssociations('paper', heavyShared)
      const readStart = performance.now()
      const project = await client.readProject('paper')
      const readElapsed = performance.now() - readStart
      const assocResult = await assocPromise
      assert.equal(project.title, 'Paper')
      assert.ok(assocResult.length > 0)
      assert.ok(readElapsed < 100, `readProject took ${readElapsed.toFixed(1)}ms while documentAssociations was running`)
    } finally {
      await client.close()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('a short page is the head of a long one: stopping at the page changes no row', async () => {
  // Ties on score, project time and name decide most of a dense page, and the
  // search stops reading files once no file left can reach the page. If it
  // stopped early, or ranked what it read differently, a short page would not
  // be the first rows of a long one.
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-document-search-page-'))
  const root = join(tempRoot, 'projects')
  const write = (name, lastBuild, files, notes = []) => {
    mkdirSync(join(root, name, '.source-lifecycle'), { recursive: true })
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(root, name, 'source', file, '..'), { recursive: true })
      writeFileSync(join(root, name, 'source', file), text)
    }
    writeFileSync(join(root, name, 'project.json'), JSON.stringify({ name, title: name === 'alpha' ? 'Alpha mean notes' : name, lastBuild }))
    writeFileSync(join(root, name, 'sync-snapshot.json'), JSON.stringify({ documents: notes.map((note, i) => ({ state: {
      typeName: 'shape', type: 'math-note', id: `shape:${name}-${i}`, props: { text: note.text }, meta: { sourceAnchor: { file: note.file, line: note.line } },
    } })) }))
  }
  const para = (i, extra = '') => `The mean ${extra}of sample ${i}.\n\nA variance line ${i}.\n\nThe mean and the variance ${i}.`
  write('alpha', '2026-11-20T00:00:00.000Z', { 'a.md': [1, 2, 3].map(i => para(i)).join('\n\n'), 'mean.md': para(9, 'mean ') },
    [{ text: 'mean check', file: 'a.md', line: 1 }])
  write('beta', '2026-11-20T00:00:00.000Z', { 'b.md': para(4), 'c/d.qmd': para(5), 'e.md': 'no hit here' })
  write('gamma', '2026-11-25T00:00:00.000Z', { 'g.md': para(6) })
  write('delta', '2026-11-01T00:00:00.000Z', { 'z.md': [7, 8].map(i => para(i)).join('\n\n') })
  const docHistoryPath = await indexSources(root, ['alpha', 'beta', 'gamma', 'delta'])
  const client = new ProjectFilesStoreClient(root)
  try {
    await client.ready()
    for (const [query, options] of [['mean', {}], ['the mean', {}], ['mean variance', {}], ['mean', { currentProject: 'beta' }], ['variance', {}]]) {
      const all = await client.searchContent(query, { ...options, limit: 500, docHistoryPath })
      assert.ok(all.length > 8, `control: ${query} has a page to cut (${all.length} rows)`)
      for (let limit = 1; limit <= all.length; limit++) {
        assert.deepEqual(await client.searchContent(query, { ...options, limit, docHistoryPath }), all.slice(0, limit), `${query} ${JSON.stringify(options)} limit ${limit}`)
      }
    }
  } finally {
    await client.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('a project the index holds no version of is searched from its source tree, and only that project', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-document-search-unindexed-'))
  const root = join(tempRoot, 'projects')
  const write = (name, files) => {
    mkdirSync(join(root, name, '.source-lifecycle'), { recursive: true })
    mkdirSync(join(root, name, 'source'), { recursive: true })
    writeFileSync(join(root, name, 'project.json'), JSON.stringify({ name, title: name }))
    for (const [file, text] of Object.entries(files)) writeFileSync(join(root, name, 'source', file), text)
  }
  write('indexed', { 'main.md': 'unindexedneedle in a built file' })
  write('never-built', { 'main.md': 'unindexedneedle in a project the index never saw' })
  const docHistoryPath = await indexSources(root, ['indexed'])
  // Left in the indexed project's tree after its build: the index decides there.
  writeFileSync(join(root, 'indexed', 'source', 'stale.md'), 'unindexedneedle in a file no build committed')
  const client = new ProjectFilesStoreClient(root)
  try {
    await client.ready()
    const rows = await client.searchContent('unindexedneedle', { docHistoryPath })
    assert.deepEqual(rows.map(row => `${row.project}:${row.file}`).sort(), ['indexed:main.md', 'never-built:main.md'])
  } finally {
    await client.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('a document search that does not finish is stopped alone, and the searches behind it answer', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'tlda-document-search-deadline-'))
  const root = join(tempRoot, 'projects')
  mkdirSync(join(root, 'paper', '.source-lifecycle'), { recursive: true })
  mkdirSync(join(root, 'paper', 'source'), { recursive: true })
  writeFileSync(join(root, 'paper', 'project.json'), JSON.stringify({ name: 'paper', title: 'Paper' }))
  writeFileSync(join(root, 'paper', 'source', 'main.md'), 'deadlineneedle in the paper')
  const docHistoryPath = await indexSources(root, ['paper'])
  const saved = ['TLDA_DOCUMENT_SEARCH_TIMEOUT_MS', 'TLDA_DOCUMENT_SEARCH_TEST_BLOCK_QUERY', 'TLDA_DOCUMENT_SEARCH_TEST_BLOCK_MS'].map(key => [key, process.env[key]])
  process.env.TLDA_DOCUMENT_SEARCH_TIMEOUT_MS = '300'
  process.env.TLDA_DOCUMENT_SEARCH_TEST_BLOCK_QUERY = 'never finishes'
  process.env.TLDA_DOCUMENT_SEARCH_TEST_BLOCK_MS = '30000'
  const client = new ProjectFilesStoreClient(root)
  try {
    await client.ready()
    const started = performance.now()
    const stuck = client.searchContent('never finishes', { docHistoryPath })
    const behind = client.searchContent('deadlineneedle', { docHistoryPath })
    await assert.rejects(stuck, /document search stopped: searchContent\(\) ran 300ms .* 1 document request\(s\) queued behind it run on the new one/)
    const rows = await behind
    assert.equal(rows.length, 1, 'the search queued behind the stuck one answers on the new worker')
    assert.ok(performance.now() - started < 10_000, 'nobody waited for the stuck query to finish')
    assert.equal((await client.readProject('paper')).title, 'Paper', 'the store is still up')
  } finally {
    await client.close()
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
