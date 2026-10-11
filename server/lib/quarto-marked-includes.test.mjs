import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareMarkedQuartoIncludes, renderWithMarkedSources, restoreMarkedQuartoIncludes } from './build-quarto-project.mjs'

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
  assert.ok(logs.some(m => /reached through a link left unmarked/.test(m)))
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

// PREPARATION THAT FAILS PART-WAY. Marking the includes writes several files in
// turn, and a later write can fail after the root and earlier includes are
// already marked. The build must then fail with that error, and every file it
// had touched must be back to its original bytes: no half-marked tree, no
// leftover tolerant metadata, and the compile must never have run.

function failingTree(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-marked-failing-'))
  t.after(() => {
    try { chmodSync(join(dir, 'chapters/part3.qmd'), 0o644) } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(join(dir, 'chapters'), { recursive: true })
  const files = {
    'chapters/root.qmd': '# Root\n\n{{< include part2.qmd >}}\n\n{{< include part3.qmd >}}\n',
    'chapters/part2.qmd': '# Part two\n\nBody two.\n',
    'chapters/part3.qmd': '# Part three\n\nBody three.\n',
  }
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text)
  return { dir, files }
}

const canMakeUnwritable = process.getuid?.() !== 0

test('a failing include write restores the root and earlier includes, fails the build, and never compiles', { skip: !canMakeUnwritable && 'running as root: a read-only file is still writable' }, async t => {
  const { dir, files } = failingTree(t)
  chmodSync(join(dir, 'chapters/part3.qmd'), 0o444)
  let compiled = false
  await assert.rejects(
    renderWithMarkedSources({
      projectDir: dir, root: 'chapters/root.qmd', errorTolerant: true, log: () => {},
      compile: async () => { compiled = true; return { outputPath: 'x' } },
    }),
    error => error.code === 'EACCES',
  )
  assert.equal(compiled, false, 'the compile must not run over half-marked sources')
  for (const rel of Object.keys(files)) {
    assert.equal(readFileSync(join(dir, rel), 'utf8'), files[rel], `${rel} is back to its original bytes`)
  }
  assert.equal(existsSync(join(dir, 'chapters/_metadata.yml')), false, 'the tolerant metadata is removed too')
})

test('the same failure inside the include preparation alone leaves nothing marked', { skip: !canMakeUnwritable && 'running as root' }, t => {
  const { dir, files } = failingTree(t)
  chmodSync(join(dir, 'chapters/part3.qmd'), 0o444)
  assert.throws(() => prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd'), error => error.code === 'EACCES')
  assert.equal(readFileSync(join(dir, 'chapters/part2.qmd'), 'utf8'), files['chapters/part2.qmd'], 'the include marked before the failure is restored')
})

test('a failing compile still restores root, includes and tolerant metadata, and its own error is the one raised', async t => {
  const { dir, files } = failingTree(t)
  await assert.rejects(
    renderWithMarkedSources({
      projectDir: dir, root: 'chapters/root.qmd', errorTolerant: true, log: () => {},
      compile: async () => {
        assert.match(readFileSync(join(dir, 'chapters/part2.qmd'), 'utf8'), /tlda-inc:/, 'sources are marked while compiling')
        throw new Error('quarto exited with status 1')
      },
    }),
    /quarto exited with status 1/,
  )
  for (const rel of Object.keys(files)) assert.equal(readFileSync(join(dir, rel), 'utf8'), files[rel])
  assert.equal(existsSync(join(dir, 'chapters/_metadata.yml')), false)
})

test('a successful render returns the compile result and the marker counts, with everything restored', async t => {
  const { dir, files } = failingTree(t)
  const { result, marked, markedIncludes } = await renderWithMarkedSources({
    projectDir: dir, root: 'chapters/root.qmd', log: () => {}, compile: async () => ({ outputPath: 'out.html' }),
  })
  assert.deepEqual(result, { outputPath: 'out.html' })
  assert.ok(marked.count > 0 && markedIncludes.count > 0)
  for (const rel of Object.keys(files)) assert.equal(readFileSync(join(dir, rel), 'utf8'), files[rel])
})

// WHAT "NOT THROUGH A LINK" MEANS. A file is marked only when it is reached by
// its own path: not a link at the leaf, not a link anywhere in a parent
// directory, not outside the tree. A file reachable under two names is marked
// once, under its real name, and restores exactly.
test('a link in a parent directory is not written through, and a file reachable under two names is marked once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-marked-parentlink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'chapters'), { recursive: true })
  mkdirSync(join(dir, 'real'), { recursive: true })
  const body = '# Shared body\n\nText.\n'
  writeFileSync(join(dir, 'real/x.qmd'), body)
  symlinkSync('../real', join(dir, 'chapters/via'))
  writeFileSync(join(dir, 'chapters/root.qmd'), '{{< include via/x.qmd >}}\n\n{{< include ../real/x.qmd >}}\n')
  const logs = []
  const marked = prepareMarkedQuartoIncludes(dir, 'chapters/root.qmd', m => logs.push(m))
  assert.deepEqual(marked.files.map(f => f.rel), ['real/x.qmd'], 'marked once, under its real name')
  assert.ok(logs.some(m => /reached through a link left unmarked/.test(m)))
  assert.equal(marked.files[0].original, body, 'the original recorded is the unmarked bytes')
  restoreMarkedQuartoIncludes(dir, marked)
  assert.equal(readFileSync(join(dir, 'real/x.qmd'), 'utf8'), body, 'restore returns the unmarked bytes, not marked ones')
})
