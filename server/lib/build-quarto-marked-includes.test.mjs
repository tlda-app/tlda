import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { includedQuartoFiles, prepareMarkedQuartoRoot, restoreMarkedQuartoRoot } from './build-quarto-project.mjs'

// A chapter that is mostly `{{< include >}}` lines carries source lines only
// for the root's own prose unless the included files are marked too; the
// editor then cannot follow the reader into most of the page.

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'marked-includes-'))
  mkdirSync(join(dir, 'chapters/shared'), { recursive: true })
  writeFileSync(join(dir, 'chapters/chapter.qmd'), [
    '---', 'title: C', '---', '',
    '{{< include shared/code.qmd >}}',
    '{{< include part.qmd >}}',
    '{{< include /chapters/rooted.qmd >}}',
    '{{< include ../../outside.qmd >}}',
    '', 'Root prose.', '',
  ].join('\n'))
  writeFileSync(join(dir, 'chapters/shared/code.qmd'), '```{r}\nx <- 1\n```\n')
  writeFileSync(join(dir, 'chapters/part.qmd'), 'Part prose.\n\n{{< include nested.qmd >}}\n{{< include part.qmd >}}\n')
  writeFileSync(join(dir, 'chapters/nested.qmd'), 'Nested prose.\n')
  writeFileSync(join(dir, 'chapters/rooted.qmd'), 'Rooted prose.\n')
  return dir
}

test('includes resolve against the including file, or the project root with a leading slash', () => {
  const dir = project()
  assert.deepEqual(includedQuartoFiles(dir, 'chapters/chapter.qmd'), [
    'chapters/shared/code.qmd',
    'chapters/part.qmd',
    'chapters/nested.qmd',
    'chapters/rooted.qmd',
  ])
})

test('the root and every included file are marked, then restored byte for byte', () => {
  const dir = project()
  const files = ['chapters/chapter.qmd', 'chapters/shared/code.qmd', 'chapters/part.qmd', 'chapters/nested.qmd', 'chapters/rooted.qmd']
  const before = Object.fromEntries(files.map(f => [f, readFileSync(join(dir, f), 'utf8')]))
  const marked = prepareMarkedQuartoRoot(dir, 'chapters/chapter.qmd')
  assert.deepEqual(marked.files, files.slice(1))
  assert.match(readFileSync(join(dir, 'chapters/chapter.qmd'), 'utf8'), /Root prose\. <!--tlda:10-->/)
  assert.match(readFileSync(join(dir, 'chapters/part.qmd'), 'utf8'), /Part prose\. <!--tlda:1@1-->/)
  assert.match(readFileSync(join(dir, 'chapters/nested.qmd'), 'utf8'), /Nested prose\. <!--tlda:1@2-->/)
  restoreMarkedQuartoRoot(dir, 'chapters/chapter.qmd', marked)
  for (const f of files) assert.equal(readFileSync(join(dir, f), 'utf8'), before[f], f)
})
