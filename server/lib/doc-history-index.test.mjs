// The historical document index, fed from a real git shadow repo into its
// real database file: a new commit is indexed against its parent, the spans of
// changed and removed files close, and unchanged spans stay open.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { DocHistoryStore } from './doc-history-store.mjs'
import { backfillShadowRepo, feedVersionCommitted, indexShadowCommit, withDocumentHistory } from './doc-history-index.mjs'

const DECK_V1 = `# Potential outcomes

The potential outcome distributions overlap, so the effect is small.

## Interpretation

What the potential outcome distributions look like tells us the spread.
`
const DECK_V2 = `# Potential outcomes

## Interpretation

What the potential outcome distributions look like tells us the spread.
`

function gitIn(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim()
}

function commitBuild(repo, files, when) {
  for (const [path, text] of Object.entries(files)) {
    const full = join(repo, path)
    if (text === null) { rmSync(full); continue }
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text)
  }
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', `Build at ${when}`], {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
  })
  return gitIn(repo, 'rev-parse', 'HEAD')
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-doc-history-'))
  const repo = join(dir, 'shadow-repo')
  mkdirSync(repo)
  gitIn(repo, 'init', '-q')
  const store = new DocHistoryStore(join(dir, 'doc-history.db'))
  return { dir, repo, store, done: async () => { await store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function spans(store, project) {
  return store.db.prepare('SELECT file, first_seq, last_seq, removed_seq FROM doc_presence WHERE project = ? ORDER BY file, first_seq').all(project)
}

test('the feeder indexes a new commit against its parent and closes the spans of changed and removed files', async () => {
  const { repo, store, done } = scratch()
  try {
    const c1 = commitBuild(repo, { 'decks/deck.qmd': DECK_V1, 'notes.md': 'A note about power.\n', 'figs/plot.png': 'not a document' }, '2026-11-10T16:05:00Z')
    const first = await feedVersionCommitted({ project: 'nsw', repoDir: repo, hash: c1, store })
    assert.equal(first.status, 'indexed')
    assert.equal(first.mode, 'tree', 'nothing indexed before: the whole tree')
    assert.equal(first.opened, 2, 'two documents; the picture is not one')

    const c2 = commitBuild(repo, { 'decks/deck.qmd': DECK_V2, 'extra.qmd': 'Unrelated.\n' }, '2026-11-10T20:42:00Z')
    const second = await feedVersionCommitted({ project: 'nsw', repoDir: repo, hash: c2, store })
    assert.equal(second.mode, 'diff', 'parent is the newest indexed version: diff-tree against it')
    assert.equal(second.closed, 1)
    assert.equal(second.opened, 2)

    const c3 = commitBuild(repo, { 'notes.md': null }, '2026-11-11T09:00:00Z')
    const third = await feedVersionCommitted({ project: 'nsw', repoDir: repo, hash: c3, store })
    assert.equal(third.mode, 'diff')
    assert.deepEqual([third.closed, third.opened, third.newBlobs], [1, 0, 0])

    assert.deepEqual(spans(store, 'nsw'), [
      { file: 'decks/deck.qmd', first_seq: 1, last_seq: 1, removed_seq: 2 },
      { file: 'decks/deck.qmd', first_seq: 2, last_seq: null, removed_seq: null },
      { file: 'extra.qmd', first_seq: 2, last_seq: null, removed_seq: null },
      { file: 'notes.md', first_seq: 1, last_seq: 2, removed_seq: 3 },
    ])

    // An unchanged paragraph is one block row, not one per version.
    const interpretation = store.db.prepare("SELECT count(*) AS n FROM doc_blocks WHERE text LIKE 'What the potential%'").get().n
    assert.equal(interpretation, 1)

    const { rows } = store.searchDocHistory('potential outcome distributions')
    const removed = rows.find(row => row.versionStatus === 'removed')
    const now = rows.find(row => row.versionStatus === 'now')
    assert.ok(removed, `a REMOVED row: ${JSON.stringify(rows)}`)
    assert.equal(removed.file, 'decks/deck.qmd')
    assert.equal(removed.line, 3)
    assert.equal(removed.removedIn.hash, c2)
    assert.equal(removed.lastVersion.hash, c1)
    assert.equal(removed.builds, 1)
    assert.equal(removed.historyUrl, `/docs/nsw/history/shadow-${c1.slice(0, 7)}/quarto/decks/deck.html#L3`)
    assert.equal(removed.cardUrl, `/docs/nsw/history/shadow-${c1.slice(0, 7)}/quarto/decks/deck.html`)
    assert.match(removed.label, new RegExp(`REMOVED in ${c2.slice(0, 7)}`))
    assert.ok(now, `a NOW row: ${JSON.stringify(rows)}`)
    assert.equal(now.line, 5, 'the line in the current version')
    assert.equal(now.lastVersion.hash, c3, 'pinned to the newest indexed version')
    assert.equal(now.firstVersion.hash, c1)
    assert.equal(now.builds, 3, 'present in all three builds, across two blobs')

    const notes = store.searchDocHistory('note about power').rows
    assert.deepEqual(notes.map(row => [row.versionStatus, row.removedIn?.hash, row.historyUrl]),
      [['removed', c3, `/docs/nsw/history/shadow-${c2.slice(0, 7)}/quarto/notes.html#L1`]])

    // Date bounds apply to when the place was present.
    assert.equal(store.searchDocHistory('note about power', { before: '2026-11-10T00:00:00.000Z' }).rows.length, 0)
    assert.equal(store.searchDocHistory('note about power', { since: '2026-11-12T00:00:00.000Z' }).rows.length, 0)
    assert.equal(store.searchDocHistory('note about power', { since: '2026-11-10T18:00:00.000Z' }).rows.length, 1)

    // The same commit twice is a no-op.
    assert.equal((await indexShadowCommit({ project: 'nsw', repoDir: repo, hash: c3, store })).status, 'already-indexed')
  } finally {
    await done()
  }
})

test('a version after a gap is indexed from its whole tree, closing spans the gap removed', async () => {
  const { repo, store, done } = scratch()
  try {
    const c1 = commitBuild(repo, { 'a.qmd': 'alpha paragraph\n', 'b.qmd': 'beta paragraph\n' }, '2026-11-01T00:00:00Z')
    await indexShadowCommit({ project: 'p', repoDir: repo, hash: c1, store })
    commitBuild(repo, { 'b.qmd': null }, '2026-11-02T00:00:00Z')
    const c3 = commitBuild(repo, { 'a.qmd': 'alpha paragraph changed\n' }, '2026-11-03T00:00:00Z')
    const result = await indexShadowCommit({ project: 'p', repoDir: repo, hash: c3, store })
    assert.equal(result.mode, 'tree')
    assert.deepEqual(spans(store, 'p'), [
      { file: 'a.qmd', first_seq: 1, last_seq: 1, removed_seq: 3 },
      { file: 'a.qmd', first_seq: 3, last_seq: null, removed_seq: null },
      { file: 'b.qmd', first_seq: 1, last_seq: 1, removed_seq: 3 },
    ])
  } finally {
    await done()
  }
})

test('the backfill walks a shadow repo oldest first with the feeder and ends at the same spans', async () => {
  const fed = scratch()
  const filled = scratch()
  try {
    for (const { repo } of [fed, filled]) {
      commitBuild(repo, { 'decks/deck.qmd': DECK_V1, 'notes.md': 'A note about power.\n' }, '2026-11-10T16:05:00Z')
      commitBuild(repo, { 'decks/deck.qmd': DECK_V2 }, '2026-11-10T20:42:00Z')
      commitBuild(repo, { 'notes.md': null }, '2026-11-11T09:00:00Z')
    }
    for (const hash of gitIn(fed.repo, 'rev-list', '--reverse', 'HEAD').split('\n')) {
      await indexShadowCommit({ project: 'nsw', repoDir: fed.repo, hash, store: fed.store })
    }
    const seen = []
    const result = await backfillShadowRepo({ project: 'nsw', repoDir: filled.repo, store: filled.store, onVersion: r => seen.push(r.mode) })
    assert.deepEqual(result, { project: 'nsw', versions: 3 })
    assert.deepEqual(seen, ['tree', 'diff', 'diff'])
    assert.deepEqual(spans(filled.store, 'nsw'), spans(fed.store, 'nsw'))
    // Re-running does no indexing, and keeps the same spans.
    assert.deepEqual(await backfillShadowRepo({ project: 'nsw', repoDir: filled.repo, store: filled.store }), { project: 'nsw', versions: 0 })
    assert.deepEqual(spans(filled.store, 'nsw'), spans(fed.store, 'nsw'))
  } finally {
    await fed.done()
    await filled.done()
  }
})

test('backfill resumes a prefix, repairs a previously indexed tail, and yields after one version', async () => {
  const { repo, store, done } = scratch()
  try {
    const c1 = commitBuild(repo, { 'a.qmd': 'alpha old paragraph\n' }, '2026-11-01T00:00:00Z')
    commitBuild(repo, { 'a.qmd': 'alpha new paragraph\n' }, '2026-11-02T00:00:00Z')
    const c3 = commitBuild(repo, { 'b.qmd': 'beta paragraph\n' }, '2026-11-03T00:00:00Z')
    await indexShadowCommit({ project: 'p', repoDir: repo, hash: c3, store })
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM doc_versions WHERE project = ?').get('p').n, 1)
    assert.deepEqual(await backfillShadowRepo({ project: 'p', repoDir: repo, store, maxVersions: 1 }), { project: 'p', versions: 1, more: true })
    assert.equal(store.docHistoryState('p').hash, c1)
    const seen = []
    assert.deepEqual(await backfillShadowRepo({ project: 'p', repoDir: repo, store, onVersion: r => seen.push(r.seq) }), { project: 'p', versions: 2 })
    assert.deepEqual(seen, [2, 3])
    assert.equal(store.searchDocHistory('alpha old').rows[0].versionStatus, 'removed')
    assert.deepEqual(await backfillShadowRepo({ project: 'p', repoDir: repo, store }), { project: 'p', versions: 0 })
  } finally { await done() }
})

test('a history project filter applies before the candidate limit', async () => {
  const { repo, store, done } = scratch()
  try {
    const first = commitBuild(repo, { 'a.qmd': 'variance in another project\n' }, '2026-11-01T00:00:00Z')
    await indexShadowCommit({ project: 'other', repoDir: repo, hash: first, store })
    const second = commitBuild(repo, { 'a.qmd': 'variance in the requested project\n' }, '2026-11-02T00:00:00Z')
    await indexShadowCommit({ project: 'requested', repoDir: repo, hash: second, store })
    const rows = store.searchDocHistory('variance', { project: 'requested', candidateLimit: 1 }).rows
    assert.equal(rows.length, 1)
    assert.equal(rows[0].project, 'requested')
    assert.deepEqual(store.searchDocHistory('variance', { project: 'missing', candidateLimit: 1 }).rows, [])
  } finally { await done() }
})

test('type:document rows: a current-source hit is marked NOW and pinned; REMOVED places keep room on a full page', () => {
  const history = {
    rows: [
      { id: 'h:now', project: 'p', file: 'd.qmd', line: 5, endLine: 5, versionStatus: 'now', lastVersion: { hash: 'c'.repeat(40), ts: 't3' }, firstVersion: { hash: 'a'.repeat(40), ts: 't1' }, builds: 3 },
      { id: 'h:gone', project: 'p', file: 'd.qmd', line: 3, versionStatus: 'removed' },
    ],
    heads: { p: { hash: 'c'.repeat(40), ts: 't3', seq: 3 } },
  }
  const scan = [{ id: 'scan', project: 'p', file: 'd.qmd', line: 5, endLine: 5, label: 'd.qmd:5' }]
  const rows = withDocumentHistory(scan, history, 50)
  assert.deepEqual(rows.map(row => [row.id, row.versionStatus]), [['scan', 'now'], ['h:gone', 'removed']])
  assert.equal(rows[0].historyUrl, `/docs/p/history/shadow-ccccccc/quarto/d.html#L5`)
  assert.equal(rows[0].label, 'd.qmd:5 · NOW')
  assert.equal(rows[0].builds, 3)
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, project: 'q', file: 'x.qmd', line: 100 + i, label: 'x' }))
  const page = withDocumentHistory(many, history, 4)
  assert.equal(page.length, 4)
  assert.ok(page.some(row => row.id === 'h:gone'), 'a full page of current hits still shows the removed place')
})

test('an oversized blob is skipped without its content ever being read', () => {
  const { dir, repo, done } = scratch()
  const finish = async () => { await done() }
  try {
    const big = `x\n${'y'.repeat(2_000_000)}\n`
    commitBuild(repo, { 'decks/deck.qmd': DECK_V1, 'huge.md': big }, '2026-11-12T10:00:00Z')
    const oversized = gitIn(repo, 'rev-parse', 'HEAD:huge.md')
    // A git shim that fails any content batch naming the oversized blob, so
    // the test observes the read itself rather than only its output. The
    // feeder runs in a child process because its git environment is fixed at
    // import time.
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const shim = join(bin, 'git')
    writeFileSync(shim, '#!/bin/sh\nif [ "$1" = "cat-file" ] && [ "$2" = "--batch" ]; then\n  tmp=$(mktemp)\n  cat > "$tmp"\n  if grep -qF "$OVERSIZED_BLOB" "$tmp"; then rm -f "$tmp"; echo "oversized blob content requested" >&2; exit 1; fi\n  "$REAL_GIT" "$@" < "$tmp"; code=$?; rm -f "$tmp"; exit $code\nfi\nexec "$REAL_GIT" "$@"\n')
    chmodSync(shim, 0o755)
    const driver = join(dir, 'feed-once.mjs')
    writeFileSync(driver, `import { DocHistoryStore } from ${JSON.stringify(join(import.meta.dirname, 'doc-history-store.mjs'))}\nimport { indexShadowCommit } from ${JSON.stringify(join(import.meta.dirname, 'doc-history-index.mjs'))}\nconst store = new DocHistoryStore(process.argv[3])\ntry {\n  const result = await indexShadowCommit({ project: 'p4', repoDir: process.argv[2], store })\n  const blobs = store.db.prepare('SELECT blob, bytes, skipped FROM doc_blobs ORDER BY blob').all()\n  console.log(JSON.stringify({ result, blobs }))\n} finally { await store.close() }\n`)
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const run = spawnSync(process.execPath, [driver, repo, join(dir, 'doc-history.db')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`, REAL_GIT: realGit, OVERSIZED_BLOB: oversized },
    })
    assert.equal(run.status, 0, `feeder failed: ${(run.stderr || '').slice(-400)}`)
    const { blobs } = JSON.parse(run.stdout)
    const skipped = blobs.find(row => row.blob === oversized)
    assert.deepEqual(skipped, { blob: oversized, bytes: Buffer.byteLength(big), skipped: 'too-large' })
    assert.ok(blobs.some(row => row.skipped === null), 'an ordinary blob is still indexed')
    return finish()
  } catch (error) {
    return finish().then(() => { throw error })
  }
})

test('a backfill of a shadow repo with no commits records no versions instead of failing', async () => {
  const { store, repo, done } = scratch()
  try {
    const result = await backfillShadowRepo({ project: 'empty', repoDir: repo, store })
    assert.deepEqual(result, { project: 'empty', versions: 0 })
  } finally {
    await done()
  }
})

test('a paragraph held by more files than a call takes arguments still answers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doc-history-wide-'))
  try {
    const store = new DocHistoryStore(join(dir, 'doc-history.db'))
    // One shared paragraph in 150,000 files: more span rows than V8 accepts
    // as spread arguments, which is what a common fence does on a real index.
    const files = 150_000
    const blobs = []
    const tree = []
    for (let i = 0; i < files; i++) {
      const blob = i.toString(16).padStart(40, '0')
      blobs.push({ blob, bytes: 20, blocks: [{ start: 1, end: 1, text: 'shared widebandparagraph' }] })
      tree.push({ file: `f${i}.md`, blob })
    }
    store.recordDocVersion({ project: 'wide', seq: 1, hash: 'a'.repeat(40), ts: '2026-11-01T00:00:00.000Z', mode: 'tree', tree, blobs })
    const result = store.searchDocHistory('widebandparagraph', { limit: 5 })
    assert.equal(result.rows.length, 5)
    assert.ok(result.rows.every(row => row.versionStatus === 'now'))
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a current document read back from the index has the passages of the file it indexed', async () => {
  const { documentPassages } = await import('../../shared/document-passages.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'doc-history-current-'))
  try {
    const repo = join(dir, 'shadow')
    mkdirSync(repo)
    gitIn(repo, 'init', '-q')
    // Whitespace-only lines, CRLF endings, a leading blank run and a paragraph
    // of short words: what a rebuilt text must not change.
    const text = '\n\n# Title line\r\n\r\n   \r\nalpha beta gamma\r\nab cd\n\t\n\n  indented alpha\nbeta tail\n'
    commitBuild(repo, { 'doc.md': text, 'other.md': 'nothing here\n', 'gone.md': 'alpha beta\n' }, '2026-11-01T00:00:00Z')
    commitBuild(repo, { 'gone.md': null }, '2026-11-02T00:00:00Z')
    const store = new DocHistoryStore(join(dir, 'doc-history.db'))
    await backfillShadowRepo({ project: 'p', repoDir: repo, store })
    const read = terms => store.currentDocumentFiles({ projects: ['p', 'never-indexed'], terms })
    const hit = read(['alpha', 'beta'])
    assert.deepEqual(hit.indexed, ['p'])
    assert.deepEqual(hit.files.map(f => f.file), ['doc.md'], 'a removed file is not current, and every term must be in the file')
    for (const terms of [['alpha', 'beta'], ['ab', 'cd'], ['title'], ['indented', 'tail']]) {
      assert.deepEqual(documentPassages(hit.text(hit.files[0].blob), terms, terms.join(' ')), documentPassages(text, terms, terms.join(' ')), terms.join(' '))
    }
    // No term of three characters narrows nothing: every current file.
    assert.deepEqual(read(['ab']).files.map(f => f.file), ['doc.md', 'other.md'])
    assert.deepEqual(read(['zzzzz']).files, [])
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('current files are found from the current versions, however long the history behind them', async () => {
  // 20 files rewritten in each of 300 builds, every paragraph holding `the`.
  // Joining the paragraphs that match to every blob and span that ever held
  // them, then keeping the open spans, costs the whole history: on testing
  // `the` did not finish in 60 s (2026-11-30). The plan has to start from the
  // open spans and read each one's paragraphs by its blob, so the work is the
  // current files whatever the history.
  const { CURRENT_FILES_CONTAINING_SQL } = await import('./doc-history-index.mjs')
  assert.equal(typeof CURRENT_FILES_CONTAINING_SQL, 'string', 'the current-files query is the one this test plans')
  const dir = mkdtempSync(join(tmpdir(), 'doc-history-deep-'))
  try {
    const store = new DocHistoryStore(join(dir, 'doc-history.db'))
    const FILES = 20
    const VERSIONS = 300
    const shared = Array.from({ length: 50 }, (_, k) => ({ start: 1 + 2 * k, end: 1 + 2 * k, text: `the shared paragraph ${k}` }))
    for (let v = 1; v <= VERSIONS; v++) {
      const tree = []
      const blobs = []
      for (let f = 0; f < FILES; f++) {
        const blob = `${v.toString(16).padStart(20, '0')}${f.toString(16).padStart(20, '0')}`
        blobs.push({ blob, bytes: 100, blocks: [...shared, { start: 101, end: 101, text: `the version ${v} of file ${f}` }] })
        tree.push({ file: `f${f}.md`, blob })
      }
      store.recordDocVersion({ project: 'deep', seq: v, hash: v.toString(16).padStart(40, '0'), ts: new Date(Date.UTC(2026, 0, 1) + v * 60_000).toISOString(), mode: 'tree', tree, blobs })
    }
    store.db.exec('ANALYZE')
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${CURRENT_FILES_CONTAINING_SQL}`).all('["deep"]', '"the"').map(row => row.detail)
    assert.match(plan[0], /^SEARCH p USING INDEX idx_doc_presence_open/, plan.join('\n'))
    assert.ok(plan.some(step => /^SEARCH bb USING PRIMARY KEY \(blob=\?\)$/.test(step)), plan.join('\n'))
    assert.ok(!plan.some(step => /idx_doc_blob_blocks_block/.test(step)), `no walk from a matching paragraph to the blobs holding it:\n${plan.join('\n')}`)
    const current = store.currentDocumentFiles({ projects: ['deep'], terms: ['the'] })
    assert.deepEqual(current.files.map(f => f.file), Array.from({ length: FILES }, (_, f) => `f${f}.md`).sort())
    assert.ok(current.files.every(f => f.blob.startsWith(VERSIONS.toString(16).padStart(20, '0'))), 'the files as the last build left them')
    assert.match(current.text(current.files[0].blob), new RegExp(`the version ${VERSIONS} of file`))
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
