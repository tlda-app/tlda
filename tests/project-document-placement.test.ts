/**
 * Which of a project's documents still need a column, and where a first visit
 * lands. Placement itself is checked in the running app; these are the rules.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { firstDeclaredRootNode, unplacedProjectDocuments, type ProjectDocument } from '../src/projectDocumentRules'
import type { SpatialDocumentNode } from '../src/spatialDocumentWorld'

const doc = (outputFile: string, format: string): ProjectDocument => ({ sourceFile: outputFile, outputFile, title: outputFile, format })
const node = (id: string, kind: 'primary' | 'materialized', path?: string) =>
  ({ id, title: id, bounds: { x: 0, y: 0, w: 800, h: 1200 }, documentRef: { id, kind, ...(path ? { path } : {}) } }) as unknown as SpatialDocumentNode

test('every document not on the canvas needs a column, except the TeX targets the build places', () => {
  const documents = [doc('main.svg', 'svg'), doc('notes.html', 'markdown'), doc('paper.tex.html', 'tex-source'), doc('_book/ch.html', 'qmd')]
  assert.deepEqual(unplacedProjectDocuments(documents, new Set(['ch.html'])).map(d => d.outputFile),
    ['notes.html', 'paper.tex.html'])
})

test('a first visit lands on the first declared root, in declared order, not the listing\'s', () => {
  const nodes = [node('spatial-primary:p', 'primary'), node('shape:notes', 'materialized', 'notes.html')]
  // The files listing puts the built document first; the declaration does not.
  const listing = [doc('main-page-1.svg', 'svg'), { ...doc('notes.html', 'markdown'), sourceFile: 'notes.md' }]
  listing[0].sourceFile = 'main.tex'
  assert.equal(firstDeclaredRootNode(['notes.md', 'main.tex'], listing, nodes)?.id, 'shape:notes')
  assert.equal(firstDeclaredRootNode(['main.tex', 'notes.md'], listing, nodes)?.id, 'spatial-primary:p')
  assert.equal(firstDeclaredRootNode([], listing, nodes), null)
})
