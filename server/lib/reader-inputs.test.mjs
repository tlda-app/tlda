import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { copyReaderInputs } from './reader-inputs.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'reader-inputs-test-'))
  const source = join(root, 'source'), dest = join(root, 'dest')
  mkdirSync(source)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text = 'fixture') => {
    mkdirSync(dirname(join(source, path)), { recursive: true })
    writeFileSync(join(source, path), text)
  }
  const link = (path, target) => {
    mkdirSync(dirname(join(source, path)), { recursive: true })
    symlinkSync(target, join(source, path))
  }
  return { root, source, dest, put, link }
}

test('contained config, extension-directory and generated-input links materialize independently', t => {
  const f = fixture(t)
  f.put('_quarto_book.yml', 'project:\n  type: default\n  output-dir: rendered\n')
  f.link('_quarto.yml', '_quarto_book.yml')
  f.put('shared/runtime/runtime.js', 'export const fixture = true')
  f.put('shared/generated/webr.qmd', 'generated input')
  f.link('_extensions/candy', '../shared/runtime')
  // Relative to _extensions, the real target is inside this source tree.
  f.link('decks/shared.qmd', '../shared/generated/webr.qmd')
  copyReaderInputs(f.source, f.dest)
  for (const path of ['_quarto.yml', '_extensions/candy/runtime.js', 'decks/shared.qmd']) {
    assert.equal(lstatSync(join(f.dest, path)).isSymbolicLink(), false)
    assert.equal(readFileSync(join(f.dest, path), 'utf8'), readFileSync(join(f.source, path), 'utf8'))
  }
  rmSync(f.source, { recursive: true })
  assert.equal(readFileSync(join(f.dest, 'decks/shared.qmd'), 'utf8'), 'generated input')
})

test('repository/private metadata, compiler caches and configured output directories are excluded', t => {
  const f = fixture(t)
  const omitted = ['.git/config', '.git-credentials', '.gitignore', '.gitattributes', '.env', '.env.local', '.aws/credentials', '.ssh/id_ed25519',
    '.config/private', '.codex/auth.json', '.mcp.json', '.npmrc', '.netrc', '.Renviron',
    '.quarto/state', '_freeze/cache', '_projects/other/source.qmd', '_book/page.html',
    '_reader/page.html', 'decks/deck_files/plot.svg', 'decks/deck_cache/cache', 'rendered/page.html']
  f.put('_quarto.yml', 'project:\n  output-dir: rendered\n')
  f.put('decks/deck.qmd', 'approved source')
  for (const path of omitted) f.put(path, 'excluded sentinel')
  copyReaderInputs(f.source, f.dest)
  for (const path of omitted) assert.equal(existsSync(join(f.dest, path)), false, path)
  assert.equal(readFileSync(join(f.dest, 'decks/deck.qmd'), 'utf8'), 'approved source')
})

test('absolute and relative escaping links refuse without copying their targets', async t => {
  for (const absolute of [false, true]) await t.test(String(absolute), t => {
    const f = fixture(t)
    const outside = join(f.root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'credential'), 'never copy this')
    f.link('external', absolute ? outside : '../outside')
    assert.throws(() => copyReaderInputs(f.source, f.dest), /link escapes build source/)
    assert.equal(existsSync(join(f.dest, 'external/credential')), false)
  })
})

test('links cannot disguise excluded metadata or configured outputs', async t => {
  for (const target of ['.env', '.git/config', 'rendered/page.html']) await t.test(target, t => {
    const f = fixture(t)
    f.put('_quarto.yml', 'project:\n  output-dir: rendered\n')
    f.put(target, 'excluded sentinel')
    f.link('innocent-name', target)
    assert.throws(() => copyReaderInputs(f.source, f.dest), /link targets excluded input/)
    assert.equal(existsSync(join(f.dest, 'innocent-name')), false)
  })
})

test('link chains and directory ancestor cycles refuse explicitly', async t => {
  await t.test('chain', t => {
    const f = fixture(t)
    f.link('one', 'two'); f.link('two', 'one')
    assert.throws(() => copyReaderInputs(f.source, f.dest), /link cycle/)
  })
  await t.test('directory', t => {
    const f = fixture(t)
    f.put('nested/input.qmd')
    f.link('nested/back', '..')
    assert.throws(() => copyReaderInputs(f.source, f.dest), /directory cycle/)
  })
})

test('configured output alias excludes its canonical directory and refuses inverse aliases', async t => {
  for (const inverseAlias of [false, true]) await t.test(String(inverseAlias), t => {
    const f = fixture(t)
    f.put('_quarto.yml', 'project:\n  output-dir: rendered\n')
    f.put('actual-output/page.html', 'must not enter reader inputs')
    f.put('deck.qmd', 'approved source')
    f.link('rendered', 'actual-output')
    if (inverseAlias) {
      f.link('alias-page.html', 'actual-output/page.html')
      assert.throws(() => copyReaderInputs(f.source, f.dest), /link targets excluded input: actual-output/)
      assert.equal(existsSync(join(f.dest, 'alias-page.html')), false)
    } else {
      copyReaderInputs(f.source, f.dest)
      assert.equal(readFileSync(join(f.dest, 'deck.qmd'), 'utf8'), 'approved source')
    }
    assert.equal(existsSync(join(f.dest, 'rendered')), false)
    assert.equal(existsSync(join(f.dest, 'actual-output')), false)
  })
})

test('an absent configured output directory permits the first reader build', t => {
  const f = fixture(t)
  f.put('_quarto.yml', 'project:\n  output-dir: not-created/yet\n')
  f.put('deck.qmd', 'approved source')
  copyReaderInputs(f.source, f.dest)
  assert.equal(readFileSync(join(f.dest, 'deck.qmd'), 'utf8'), 'approved source')
  assert.equal(existsSync(join(f.dest, 'not-created')), false)
})

test('configured output aliases must remain contained and cycle-free', async t => {
  for (const target of ['../outside', 'rendered', '.']) await t.test(target, t => {
    const f = fixture(t)
    mkdirSync(join(f.root, 'outside'))
    f.put('_quarto.yml', 'project:\n  output-dir: rendered\n')
    f.link('rendered', target)
    assert.throws(() => copyReaderInputs(f.source, f.dest), /escapes build source|link cycle|build source itself/)
  })
})

test('an escaping project-config link refuses before YAML content is read', t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'outside.yml'), ': [invalid YAML')
  f.link('_quarto.yml', '../outside.yml')
  assert.throws(() => copyReaderInputs(f.source, f.dest), /link escapes build source/)
})

test('a link to a file that does not exist is skipped with one warning naming it, and the rest is copied', t => {
  const f = fixture(t)
  f.put('decks/deck.qmd', 'deck')
  f.put('homework/other.css', 'css')
  // The course case: exams/homework.css -> ../homework/homework.css, which is gone.
  f.link('exams/homework.css', '../homework/homework.css')
  f.link('exams/chain.css', 'homework.css')
  const warnings = []
  copyReaderInputs(f.source, f.dest, { warn: message => warnings.push(message) })
  assert.equal(readFileSync(join(f.dest, 'decks/deck.qmd'), 'utf8'), 'deck')
  assert.equal(readFileSync(join(f.dest, 'homework/other.css'), 'utf8'), 'css')
  assert.equal(existsSync(join(f.dest, 'exams/homework.css')), false)
  assert.equal(existsSync(join(f.dest, 'exams/chain.css')), false)
  assert.deepEqual(warnings.sort(), [
    'reader input link target does not exist: exams/chain.css -> homework/homework.css; not copied for the reader render',
    'reader input link target does not exist: exams/homework.css -> homework/homework.css; not copied for the reader render',
  ])
})

test('a dangling link that escapes the tree, or names excluded input, is still refused', async t => {
  await t.test('escape', t => {
    const f = fixture(t)
    f.put('decks/deck.qmd')
    f.link('exams/away.css', '../../elsewhere/missing.css')
    assert.throws(() => copyReaderInputs(f.source, f.dest, { warn: () => assert.fail('an escape is not a warning') }), /link escapes build source/)
  })
  await t.test('excluded', t => {
    const f = fixture(t)
    f.link('innocent', '.env.missing')
    assert.throws(() => copyReaderInputs(f.source, f.dest, { warn: () => assert.fail('excluded input is not a warning') }), /link targets excluded input/)
  })
})
