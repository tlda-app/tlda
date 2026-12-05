// The class publisher says why an edit will not be posted. Tonight's case: a
// chapter marked `ready: true` in the index item, read from course main where
// it is not, and listed in book.chapters but linked from nowhere on the index
// page, so nothing selected it and the dry run said nothing.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { classPublishNotices, formatClassPublishNotices } from './class-publish-notices.mjs'

const chapter = (title, ready) => `---\ntitle: "${title}"\n${ready ? 'ready: true\n' : ''}---\n\nText.\n`

function course(t) {
  const root = mkdtempSync(join(tmpdir(), 'class-publish-notices-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  // The bound index item, and course main where unbound chapters are read.
  write('index/_quarto.yml', 'project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - part: part3.qmd\n      chapters:\n        - chapters/trees.qmd\n        - chapters/sampling.qmd\n        - chapters/concentration.qmd\n')
  write('index/index.qmd', '# Course\n')
  write('index/chapters/trees.qmd', chapter('Trees', true))
  write('index/chapters/sampling.qmd', chapter('Sampling', true))
  write('main/chapters/trees.qmd', chapter('Trees', false))
  write('main/chapters/sampling.qmd', chapter('Sampling', true))
  write('main/chapters/concentration.qmd', chapter('Concentration', false))
  write('main/part3.qmd', '# Part 3\n')
  const live = source => join(root, 'main', source)
  const spec = {
    documents: ['index.qmd', 'chapters/sampling.qmd'], decks: [],
    // The generator consults a source when the index page links it.
    sourceDependencies: ['index.qmd', 'chapters/sampling.qmd', 'chapters/concentration.qmd'],
    sourcePaths: Object.fromEntries(['chapters/trees.qmd', 'chapters/sampling.qmd', 'chapters/concentration.qmd', 'part3.qmd'].map(s => [s, live(s)])),
    sourceOwners: { 'index.qmd': 'index' },
  }
  return { indexDir: join(root, 'index'), spec, root }
}

test('an edit made in the index item that the publisher reads elsewhere is named, with the field and where it is read', t => {
  const { indexDir, spec, root } = course(t)
  const notices = classPublishNotices({ indexDir, spec, edited: ['chapters/trees.qmd', 'chapters/sampling.qmd'] })
  assert.deepEqual(notices.divergent, [{ source: 'chapters/trees.qmd', readFrom: join(root, 'main/chapters/trees.qmd'), fields: ['ready:'] }])
  const text = formatClassPublishNotices(notices, indexDir)
  assert.match(text, /^not read: 1 source\(s\) edited in the index item/m)
  assert.match(text, new RegExp(`^  chapters/trees\\.qmd: ready: differs; read from ${join(root, 'main/chapters/trees.qmd').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm'))
})

test('a book.chapters root the index page does not link is listed as never selected; a linked one not ready, as withheld', t => {
  const { indexDir, spec, root } = course(t)
  const notices = classPublishNotices({ indexDir, spec, edited: [] })
  assert.deepEqual(notices.unlinked, ['part3.qmd', 'chapters/trees.qmd'])
  assert.deepEqual(notices.withheld, [{ source: 'chapters/concentration.qmd', readFrom: join(root, 'main/chapters/concentration.qmd') }])
  const text = formatClassPublishNotices(notices, indexDir)
  assert.match(text, /^never selected: 2 book\.chapters root\(s\) that index\.qmd does not link/m)
  assert.match(text, /^  chapters\/trees\.qmd$/m)
  assert.match(text, /^withheld: 1 book\.chapters root\(s\) linked from index\.qmd but not ready: true/m)
})

test('nothing to say prints nothing', t => {
  const { indexDir, spec } = course(t)
  spec.documents.push('chapters/trees.qmd', 'chapters/concentration.qmd', 'part3.qmd')
  assert.equal(formatClassPublishNotices(classPublishNotices({ indexDir, spec, edited: ['chapters/sampling.qmd'] }), indexDir), '')
})
