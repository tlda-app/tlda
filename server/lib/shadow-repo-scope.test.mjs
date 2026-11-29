import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { isGeneratedSvgCompanionPdf } from './shadow-repo.mjs'

test('SVG companion PDFs are generated build inputs, not source scope', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-scope-'))
  try {
    fs.mkdirSync(path.join(root, 'figures'))
    fs.writeFileSync(path.join(root, 'figures', 'plot.svg'), '<svg/>')

    assert.equal(isGeneratedSvgCompanionPdf('figures/plot.pdf', root), true)
    assert.equal(isGeneratedSvgCompanionPdf('figures/source-only.pdf', root), false)
    assert.equal(isGeneratedSvgCompanionPdf('figures/plot.svg', root), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('versioned copy skips OS metadata and a file that vanished before the copy', async () => {
  const { syncVersionedFiles } = await import('./shadow-repo.mjs')
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-copy-src-'))
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-copy-dst-'))
  try {
    fs.mkdirSync(path.join(src, 'homework'))
    fs.writeFileSync(path.join(src, 'homework', 'homework-calibration.qmd'), '# hw\n')
    fs.writeFileSync(path.join(src, 'homework', '._homework-calibration.qmd'), 'appledouble')
    fs.writeFileSync(path.join(src, '.DS_Store'), 'x')
    // Listed in the manifest, gone from disk: the failure was ENOENT lstat on exactly this.
    const scope = ['.DS_Store', 'homework/._homework-calibration.qmd', 'homework/homework-calibration.qmd', 'homework/gone.qmd']
    const { skipped } = await syncVersionedFiles(scope, src, dst)
    assert.deepEqual(skipped, ['homework/gone.qmd'])
    assert.equal(fs.readFileSync(path.join(dst, 'homework', 'homework-calibration.qmd'), 'utf8'), '# hw\n')
    assert.equal(fs.existsSync(path.join(dst, 'homework', '._homework-calibration.qmd')), false)
    assert.equal(fs.existsSync(path.join(dst, '.DS_Store')), false)
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
    fs.rmSync(dst, { recursive: true, force: true })
  }
})

test('OS metadata is not source', async () => {
  const { isSourceFilePath } = await import('../../shared/source-manifest.mjs')
  assert.equal(isSourceFilePath('homework/._homework-calibration.qmd'), false)
  assert.equal(isSourceFilePath('decks/.DS_Store'), false)
})

// The tree an emptied shadow plus a fresh copy of every versioned file gives:
// what the snapshot did before it kept unchanged files.
async function clearedCopy(scope, src, dst) {
  for (const entry of fs.readdirSync(dst)) if (entry !== '.git' && entry !== '.gitignore') fs.rmSync(path.join(dst, entry), { recursive: true, force: true })
  const { isOsMetadataPath } = await import('../../shared/source-manifest.mjs')
  for (const rel of scope) {
    if (isOsMetadataPath(rel) || !fs.existsSync(path.join(src, rel)) && !isLink(path.join(src, rel))) continue
    fs.mkdirSync(path.dirname(path.join(dst, rel)), { recursive: true })
    fs.cpSync(path.join(src, rel), path.join(dst, rel), { recursive: true, verbatimSymlinks: true })
  }
}
function isLink(p) { try { return fs.lstatSync(p).isSymbolicLink() } catch { return false } }
function treeOf(root) {
  const out = []
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (!prefix && entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) out.push(`${rel} -> ${fs.readlinkSync(full)}`)
      else if (entry.isDirectory()) walk(full, rel)
      else out.push(`${rel} ${(fs.statSync(full).mode & 0o111) ? 'x' : '-'} ${fs.readFileSync(full, 'utf8')}`)
    }
  }
  walk(root, '')
  return out
}

test('the shadow tree matches a cleared copy across edits, deletions, renames and type changes, and keeps unchanged files in place', async () => {
  const { syncVersionedFiles } = await import('./shadow-repo.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-sync-'))
  const src = path.join(root, 'src'), kept = path.join(root, 'kept'), cleared = path.join(root, 'cleared')
  for (const dir of [src, kept, cleared]) fs.mkdirSync(dir)
  for (const dir of [kept, cleared]) { fs.mkdirSync(path.join(dir, '.git')); fs.writeFileSync(path.join(dir, '.gitignore'), 'x\n') }
  const write = (rel, text, mode = 0o644) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), text); fs.chmodSync(path.join(src, rel), mode) }
  const link = (rel, target) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.rmSync(path.join(src, rel), { recursive: true, force: true }); fs.symlinkSync(target, path.join(src, rel)) }
  const steps = [
    () => { write('deck.qmd', 'one'); write('shared/code.qmd', 'code'); write('bin/run.py', 'run', 0o755); link('decks/shared', '../shared'); return ['deck.qmd', 'shared/code.qmd', 'bin/run.py', 'decks/shared'] },
    () => { write('deck.qmd', 'two'); return ['deck.qmd', 'shared/code.qmd', 'bin/run.py', 'decks/shared'] },
    // the link becomes a real directory: nothing may be written through the old link
    () => { fs.rmSync(path.join(src, 'decks/shared')); write('decks/shared/own.qmd', 'own'); return ['deck.qmd', 'shared/code.qmd', 'bin/run.py', 'decks/shared/own.qmd'] },
    // a file leaves the scope, another is renamed, an executable bit changes
    () => { fs.chmodSync(path.join(src, 'bin/run.py'), 0o644); write('shared/renamed.qmd', 'code'); return ['deck.qmd', 'shared/renamed.qmd', 'bin/run.py', 'decks/shared/own.qmd'] },
    // the directory becomes a link again; a manifest file has vanished from disk
    () => { fs.rmSync(path.join(src, 'decks/shared'), { recursive: true }); link('decks/shared', '../shared'); return ['deck.qmd', 'shared/renamed.qmd', 'bin/run.py', 'decks/shared', 'gone.qmd'] },
  ]
  try {
    for (const step of steps) {
      const scope = step()
      const before = fs.existsSync(path.join(kept, 'shared/renamed.qmd')) ? fs.statSync(path.join(kept, 'shared/renamed.qmd')).ino : null
      const { skipped } = await syncVersionedFiles(scope, src, kept)
      await clearedCopy(scope, src, cleared)
      assert.deepEqual(treeOf(kept), treeOf(cleared))
      assert.deepEqual(skipped, scope.includes('gone.qmd') ? ['gone.qmd'] : [])
      if (before !== null) assert.equal(fs.statSync(path.join(kept, 'shared/renamed.qmd')).ino, before, 'an unchanged file is left in place')
      assert.equal(fs.readFileSync(path.join(src, 'shared/code.qmd'), 'utf8'), 'code', 'nothing is written through a link into the source')
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
