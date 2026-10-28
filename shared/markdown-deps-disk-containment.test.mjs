import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scanMarkdownDependencyClosure } from './markdown-deps.mjs'

for (const boundary of ['outside', 'excluded']) {
  test(`disk capture follows filesystem dot-dot semantics through ${boundary} symlinks`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-disk-containment-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const root = path.join(dir, 'root')
    const target = boundary === 'outside' ? path.join(dir, 'outside') : path.join(root, 'excluded')
    fs.mkdirSync(path.join(target, 'sub'), { recursive: true })
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, 'main.qmd'), '{{< include entry.qmd >}}\n')
    fs.writeFileSync(path.join(root, 'payload.qmd'), 'INSIDE\n')
    fs.writeFileSync(path.join(target, 'payload.qmd'), 'BOUNDARY CONTENT\n')
    fs.symlinkSync(path.join(target, 'sub'), path.join(root, 'safe'))
    fs.symlinkSync('safe/../payload.qmd', path.join(root, 'entry.qmd'))
    assert.equal(fs.realpathSync.native(path.join(root, 'entry.qmd')), fs.realpathSync.native(path.join(target, 'payload.qmd')))
    assert.equal(fs.readFileSync(path.join(root, 'entry.qmd'), 'utf8'), 'BOUNDARY CONTENT\n')
    const closure = scanMarkdownDependencyClosure('main.qmd', root, { diskCapture: true, exclude: ['excluded'] })
    assert.deepEqual(closure.captureFiles, ['main.qmd'], 'neither the alias nor the false lexical target may be captured')
    assert.deepEqual(closure.files, ['main.qmd'], 'the outside/excluded body may not enter the source walk')
  })
}

test('disk capture watches a missing canonical target through contained symlinks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-disk-missing-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'inputs/sub'), { recursive: true })
  fs.writeFileSync(path.join(root, 'main.qmd'), '{{< include entry.qmd >}}\n')
  fs.symlinkSync('inputs/sub', path.join(root, 'safe'))
  fs.symlinkSync('safe/later.qmd', path.join(root, 'entry.qmd'))
  const missing = scanMarkdownDependencyClosure('main.qmd', root, { diskCapture: true })
  assert.ok(missing.watchFiles.includes('inputs/sub/later.qmd'))
  assert.ok(!missing.captureFiles.includes('entry.qmd'))
  fs.writeFileSync(path.join(root, 'inputs/sub/later.qmd'), 'Now present\n')
  const present = scanMarkdownDependencyClosure('main.qmd', root, { diskCapture: true })
  assert.deepEqual(present.captureFiles, ['entry.qmd', 'inputs/sub/later.qmd', 'main.qmd', 'safe'])
})

test('disk capture admits an absolute directory alias to the canonical project root', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-disk-root-alias-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'inputs'))
  fs.writeFileSync(path.join(root, 'main.qmd'), '{{< include root-alias/inputs/part.qmd >}}\n')
  fs.writeFileSync(path.join(root, 'inputs/part.qmd'), 'Contained source\n')
  fs.symlinkSync(fs.realpathSync.native(root), path.join(root, 'root-alias'))
  const closure = scanMarkdownDependencyClosure('main.qmd', root, { diskCapture: true })
  assert.deepEqual(closure.captureFiles, ['inputs/part.qmd', 'main.qmd', 'root-alias'])
  assert.deepEqual(closure.missing, [])
})
