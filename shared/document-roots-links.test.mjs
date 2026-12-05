// A link points at a document; it does not include it. The documents in a tree
// are the nodes of the include graph with no incoming edge, so a link counted as
// an edge demoted whatever it pointed at. Notes that linked into a paper by line
// (`[proof](../paper.tex#L2442)`) left the paper with no document status, and a
// source room's revision published the notes without the paper.
import assert from 'node:assert/strict'
import test from 'node:test'

import { documentRootsIn } from './document-roots.mjs'

const rootsOf = async tree => (await documentRootsIn(Object.keys(tree), file => tree[file])).map(root => root.path)

test('notes that link into a paper by line do not demote the paper', async () => {
  const roots = await rootsOf({
    'paper.tex': '\\documentclass{article}\\input{macros}\\begin{document}Proof.\\end{document}',
    'macros.tex': '\\newcommand{\\E}{\\mathbb{E}}',
    'checks/README.md': '# Checks\n\nSee [the stable fit notes](stable-fit/README.md).\n',
    'checks/stable-fit/README.md': '# Stable fit\n\n[Current sphere proof](../../paper.tex#L2442) and [signed identity](../../paper.tex#L1432).\n',
    'checks/stable-fit/level.md': '# Level\n\n<a href="../../paper.tex">the paper</a>\n',
  })
  assert.ok(roots.includes('paper.tex'), `the paper is a document: ${JSON.stringify(roots)}`)
  assert.ok(!roots.includes('macros.tex'), 'a TeX input is still included')
})

test('a Quarto include still makes the included file part of its document', async () => {
  const roots = await rootsOf({
    'index.qmd': '# Book\n\n{{< include part.qmd >}}\n',
    'part.qmd': '## Part\n',
  })
  assert.deepEqual(roots, ['index.qmd'])
})

test('a linked note is a document of its own, beside the page that links it', async () => {
  const roots = await rootsOf({
    'index.qmd': '# Book\n\n[the notes](notes.md)\n',
    'notes.md': '# Notes\n',
  })
  assert.deepEqual(roots.sort(), ['index.qmd', 'notes.md'])
})

test('a TeX input still makes the included file part of its document', async () => {
  const roots = await rootsOf({
    'main.tex': '\\documentclass{article}\\begin{document}\\input{chapter}\\end{document}',
    'chapter.tex': '\\section{One}',
  })
  assert.deepEqual(roots, ['main.tex'])
})
