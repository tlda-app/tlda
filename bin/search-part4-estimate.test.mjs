// The Search Part 4 estimate, run as the real command on scratch shadow repos:
// it reports what the index would hold and writes nothing.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const SCRIPT = join(import.meta.dirname, 'search-part4-estimate.mjs')
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

function commitBuild(repo, files) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) { rmSync(join(repo, path)); continue }
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'Build at now'], { cwd: repo, env: GIT_ENV })
}

function shadow(projectsDir, name) {
  const repo = join(projectsDir, name, 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  return repo
}

// Every file under `dir` (git internals included): path, size, mtime, content.
function snapshot(dir) {
  const out = []
  const walk = rel => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) { out.push(`${path}/`); walk(path); continue }
      const stat = statSync(join(dir, path))
      out.push(`${path} ${stat.size} ${stat.mtimeMs} ${createHash('sha1').update(readFileSync(join(dir, path))).digest('hex')}`)
    }
  }
  walk('')
  return out.sort()
}

test('the estimate reports blobs, blocks and size per project and in total, and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-search-estimate-'))
  try {
    const projectsDir = join(dir, 'projects')
    const a = shadow(projectsDir, 'alpha')
    commitBuild(a, { 'deck.qmd': 'Shared paragraph.\n\nAlpha one.\n', 'fig.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) })
    commitBuild(a, { 'deck.qmd': 'Shared paragraph.\n\nAlpha two.\n' })
    commitBuild(a, { '_freeze/cache.md': 'build output, not a document\n' })
    const b = shadow(projectsDir, 'beta')
    commitBuild(b, { 'notes.md': 'Shared paragraph.\n\nBeta only.\n', 'bin.txt': Buffer.from([65, 0, 66]) })
    mkdirSync(join(projectsDir, 'not-a-project'))
    const before = snapshot(dir)

    const out = execFileSync(process.execPath, [SCRIPT, '--projects-dir', projectsDir, '--json'], { encoding: 'utf8' })
    const report = JSON.parse(out)
    const alpha = report.projects.find(row => row.project === 'alpha')
    const beta = report.projects.find(row => row.project === 'beta')
    assert.deepEqual(report.projects.map(row => row.project), ['alpha', 'beta'])
    assert.equal(alpha.commits, 3)
    assert.equal(alpha.documentBlobs, 2, 'two versions of deck.qmd; the picture and _freeze are not documents')
    assert.equal(alpha.blocks, 4)
    assert.equal(alpha.newDistinctBlocks, 3, 'the shared paragraph is one block')
    assert.equal(alpha.presenceSpans, 2)
    assert.equal(beta.documentBlobs, 1)
    assert.equal(beta.skippedBlobs, 1, 'a .txt holding a NUL byte is binary')
    assert.equal(beta.newDistinctBlocks, 1, 'the paragraph alpha already has is not counted again')
    assert.equal(report.totals.distinctBlocks, 4)
    assert.equal(report.totals.distinctBlockBytes, Buffer.byteLength('Shared paragraph.Alpha one.Alpha two.Beta only.'))
    assert.equal(report.totals.estimate.ftsBytes, report.totals.distinctBlockBytes * 3)
    assert.ok(report.totals.estimate.totalBytes > report.totals.estimate.ftsBytes)
    assert.deepEqual(report.failures, [])

    const text = execFileSync(process.execPath, [SCRIPT, '--projects-dir', projectsDir], { encoding: 'utf8' })
    assert.match(text, /TOTAL: 2 projects, 4 versions, 3 distinct document blobs/)
    assert.match(text, /ESTIMATE: doc_blocks .* \+ doc_blocks_fts .* \(trigram ×3\)/)

    assert.deepEqual(snapshot(dir), before, 'the estimate changed nothing on disk')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
