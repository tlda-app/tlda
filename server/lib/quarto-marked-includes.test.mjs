import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareMarkedQuartoIncludes, restoreMarkedQuartoIncludes } from './build-quarto-project.mjs'

// The root's include closure is marked in the disposable build tree and put
// back afterwards. What must hold: every plain included file is marked and
// restored byte for byte; a link is never written through; a file the project's
// own `.closure` excludes is left alone; the root itself is not this function's.

function tree(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-marked-includes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'chapters'), { recursive: true })
  mkdirSync(join(dir, 'shared'), { recursive: true })
  mkdirSync(join(dir, '_extensions'), { recursive: true })
  const files = {
    'chapters/root.qmd': '# Root\n\n{{< include part2.qmd >}}\n\n{{< include link.qmd >}}\n\n{{< include ../_extensions/ext.qmd >}}\n',
    'chapters/part2.qmd': '# Part two\n\nBody of part two.\n',
    'shared/target.qmd': '# Linked target\n\nShared body.\n',
    '_extensions/ext.qmd': '# Extension\n\nNot authored.\n',
    '.closure': '_extensions\n',
  }
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text)
  symlinkSync('../shared/target.qmd', join(dir, 'chapters/link.qmd'))
  return { dir, files }
}

test('plain included files are marked with their own file, and restore is exact', t => {
  const { dir, files } = tree(t)
  const logs = []
  const marked = prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd', m => logs.push(m))
  assert.ok(marked, 'something was marked')
  // The link's own path is skipped; its target is a member of the closure in
  // its own right and is marked as the file it really is.
  assert.deepEqual(marked.files.map(f => f.rel), ['chapters/part2.qmd', 'shared/target.qmd'])
  const onDisk = readFileSync(join(dir, 'chapters/part2.qmd'), 'utf8')
  assert.match(onDisk, /# Part two <!--tlda-inc:chapters%2Fpart2\.qmd:1-->/)
  restoreMarkedQuartoIncludes(dir, marked, m => logs.push(m))
  assert.equal(readFileSync(join(dir, 'chapters/part2.qmd'), 'utf8'), files['chapters/part2.qmd'])
  assert.equal(readFileSync(join(dir, 'shared/target.qmd'), 'utf8'), files['shared/target.qmd'], 'restore is exact for the target too')
})

test('a link is never written through, and an excluded file is left alone', t => {
  const { dir, files } = tree(t)
  const logs = []
  const marked = prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd', m => logs.push(m))
  // The link is still a link, pointing at the same target, and the bytes read
  // through it are the target's, which carries the marker under its real name.
  assert.equal(readlinkSync(join(dir, 'chapters/link.qmd')), '../shared/target.qmd')
  assert.match(readFileSync(join(dir, 'chapters/link.qmd'), 'utf8'), /tlda-inc:shared%2Ftarget\.qmd:1/)
  assert.equal(readFileSync(join(dir, '_extensions/ext.qmd'), 'utf8'), files['_extensions/ext.qmd'], 'a .closure exclude is untouched')
  assert.ok(logs.some(m => /included link\(s\) left unmarked/.test(m)))
  restoreMarkedQuartoIncludes(dir, marked)
  assert.equal(readFileSync(join(dir, 'shared/target.qmd'), 'utf8'), files['shared/target.qmd'])
})

test('the root file is not marked here, and a root with no includes marks nothing', t => {
  const { dir, files } = tree(t)
  prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd')
  assert.equal(readFileSync(join(dir, 'chapters/root.qmd'), 'utf8'), files['chapters/root.qmd'])
  writeFileSync(join(dir, 'chapters/alone.qmd'), '# Alone\n\nNo includes.\n')
  assert.equal(prepareMarkedQuartoIncludes(dir, 'chapters/alone.qmd'), null)
})

test('non-markdown roots are passed through untouched', t => {
  const { dir } = tree(t)
  writeFileSync(join(dir, 'chapters/nb.ipynb'), '{}')
  assert.equal(prepareMarkedQuartoIncludes(dir, 'chapters/nb.ipynb'), null)
})

test('restore attempts every file before it throws', t => {
  const { dir, files } = tree(t)
  writeFileSync(join(dir, 'chapters/part3.qmd'), '# Three\n\nBody three.\n')
  writeFileSync(join(dir, 'chapters/root.qmd'), '{{< include part2.qmd >}}\n\n{{< include part3.qmd >}}\n')
  const marked = prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd')
  assert.equal(marked.files.length, 2)
  // Make the first file's restore fail by replacing it with a directory.
  rmSync(join(dir, marked.files[0].rel))
  mkdirSync(join(dir, marked.files[0].rel))
  assert.throws(() => restoreMarkedQuartoIncludes(dir, marked), /could not restore 1 marked include/)
  assert.equal(readFileSync(join(dir, marked.files[1].rel), 'utf8'), marked.files[1].original, 'the second file was still restored')
  void files
})

test('a `~` library line in .closure is left unmarked, like an exclude', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-marked-library-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'chapters'), { recursive: true })
  mkdirSync(join(dir, 'shared'), { recursive: true })
  writeFileSync(join(dir, '.closure'), '# library: present for the render, not content\n~shared\n')
  writeFileSync(join(dir, 'chapters/root.qmd'), '# Root\n\n{{< include part2.qmd >}}\n\n{{< include ../shared/lib.qmd >}}\n')
  writeFileSync(join(dir, 'chapters/part2.qmd'), '# Part two\n\nBody.\n')
  const library = '```{r}\nhelper <- function() 1\n```\n'
  writeFileSync(join(dir, 'shared/lib.qmd'), library)
  const marked = prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd')
  assert.deepEqual(marked.files.map(f => f.rel), ['chapters/part2.qmd'])
  assert.equal(readFileSync(join(dir, 'shared/lib.qmd'), 'utf8'), library, 'library file untouched')
  restoreMarkedQuartoIncludes(dir, marked)
})
