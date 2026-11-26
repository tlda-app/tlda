// A companion's Lean check record reaches the paper's reading metadata: each
// block carries its endpoint's status under `check`, from the accepted record.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectReadingBlocks } from './lean-reading.mjs'

const paper = ['\\documentclass{article}', '\\begin{document}',
  '\\begin{theorem}\\label{thm:exact}', 'Adding zero preserves the value.', '\\end{theorem}',
  '\\begin{theorem}\\label{thm:partial}', 'Zero added on the left preserves the value.', '\\end{theorem}',
  '\\end{document}', ''].join('\n')
const companion = ['-- ---- \\ref{thm:exact} ----', '-- > Adding zero preserves the value.',
  'theorem exact (n : Nat) : n + 0 = n := borrowed_lemma n', '',
  '-- ---- \\ref{thm:partial} ----', '-- > Zero added on the left preserves the value.',
  'theorem partial_claim (n : Nat) : 0 + n = n := by sorry', ''].join('\n')
const file = 'checks/main/claims.lean'
const sha = createHash('sha256').update(companion).digest('hex')
const record = sha256 => JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file, sha256,
  revision: 'c'.repeat(40), checkedAt: '2026-11-26T00:00:00.000Z', ok: true, endpoints: [
    { label: 'thm:exact', name: 'exact', statement: '∀ (n : Nat), n + 0 = n', axioms: ['borrowed_lemma'], sorry: false },
    { label: 'thm:partial', name: 'partial_claim', statement: '∀ (n : Nat), 0 + n = n', axioms: ['sorryAx'], sorry: true },
  ] })

function project(t, recordText) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'checks/main'), { recursive: true })
  writeFileSync(join(dir, 'main.tex'), paper)
  writeFileSync(join(dir, file), companion)
  if (recordText !== undefined) writeFileSync(join(dir, `${file}.lean-check.json`), recordText)
  return dir
}
const byLabel = blocks => Object.fromEntries(blocks.map(block => [block.label, block.check]))
const all = async paths => new Set(paths)

test('an accepted record gives each block its endpoint status', async t => {
  const checks = byLabel(await collectReadingBlocks(project(t, record(sha)), 'main.tex', ['main.tex'], all))
  assert.equal(checks['thm:exact'].status, 'checked')
  assert.deepEqual(checks['thm:exact'].assumes, ['borrowed_lemma'])
  assert.equal(checks['thm:exact'].name, 'exact')
  assert.equal(checks['thm:partial'].status, 'partial')
  assert.equal(checks['thm:partial'].toolchain, 'leanprover/lean4:v4.36.0')
})

test('a record of other bytes is stale; no record, or one outside the accepted tree, is not checked', async t => {
  const stale = byLabel(await collectReadingBlocks(project(t, record('f'.repeat(64))), 'main.tex', ['main.tex'], all))
  assert.equal(stale['thm:exact'].status, 'stale')
  assert.equal(stale['thm:exact'].currentSha256, sha)
  const none = byLabel(await collectReadingBlocks(project(t), 'main.tex', ['main.tex'], all))
  assert.equal(none['thm:exact'].status, 'not-checked')
  const unaccepted = byLabel(await collectReadingBlocks(project(t, record(sha)), 'main.tex', ['main.tex'],
    async paths => new Set(paths.filter(path => !path.endsWith('.lean-check.json')))))
  assert.equal(unaccepted['thm:exact'].status, 'not-checked')
})

test('a malformed record checks nothing and says why', async t => {
  const checks = byLabel(await collectReadingBlocks(project(t, '{"version": 9}'), 'main.tex', ['main.tex'], all))
  assert.equal(checks['thm:exact'].status, 'not-checked')
  assert.match(checks['thm:exact'].error, /claims\.lean\.lean-check\.json: unsupported version/)
})
