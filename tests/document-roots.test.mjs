import assert from 'node:assert/strict'
import test from 'node:test'

import { defaultTexTarget, firstDeclaredRoot, latexDocumentRootPaths, normalizeDocumentRoots } from '../shared/document-roots.mjs'

test('document roots carry their own format and preserve mixed projects', () => {
  assert.deepEqual(
    normalizeDocumentRoots([
      { path: './paper.tex', format: 'svg' },
      { path: 'notes.md', format: 'markdown' },
      { path: 'lecture.qmd', format: 'qmd' },
    ]),
    [
      { path: 'paper.tex', format: 'svg' },
      { path: 'notes.md', format: 'markdown' },
      { path: 'lecture.qmd', format: 'qmd' },
    ],
  )
})

test('legacy project metadata still exposes its primary document root', () => {
  assert.deepEqual(
    normalizeDocumentRoots(null, { mainFile: 'README.md', format: 'markdown' }),
    [{ path: 'README.md', format: 'markdown' }],
  )
})

test('declared TeX documents are build targets without an externaldocument edge', () => {
  assert.deepEqual(latexDocumentRootPaths([
    { path: 'revision/manuscript.tex', format: 'svg' },
    { path: 'revision/supplementary_appendix.tex', format: 'svg' },
  ], {
    mainFile: 'revision/manuscript.tex',
    xrSiblings: ['revision/manuscript.tex'],
  }), [
    'revision/manuscript.tex',
    'revision/supplementary_appendix.tex',
  ])
})

test('a request naming no TeX target means the last build\'s first target, else the first TeX root', () => {
  const roots = [{ path: 'notes.md', format: 'markdown' }, { path: 'paper/main.tex', format: 'svg' }, { path: 'letter.tex', format: 'svg' }]
  assert.deepEqual(defaultTexTarget({ documentRoots: roots }), { texBase: 'main', mainFile: 'paper/main.tex' })
  assert.deepEqual(defaultTexTarget({ documentRoots: roots, targets: [{ texBase: 'letter', mainFile: 'letter.tex', pages: 2 }] }),
    { texBase: 'letter', mainFile: 'letter.tex' })
  // A record's own main file is never consulted when it declares roots.
  assert.equal(defaultTexTarget({ documentRoots: [{ path: 'deck.qmd', format: 'qmd' }], mainFile: 'old.tex' }), null)
})

test('the first declared root, or the first of a format', () => {
  const project = { documentRoots: [{ path: 'README.md', format: 'markdown' }, { path: 'deck.qmd', format: 'qmd' }] }
  assert.equal(firstDeclaredRoot(project), 'README.md')
  assert.equal(firstDeclaredRoot(project, 'qmd'), 'deck.qmd')
  assert.equal(firstDeclaredRoot(project, 'pdf'), null)
})
