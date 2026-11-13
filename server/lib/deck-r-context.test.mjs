import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractDeckRContext, resolveProjectDeckRContext } from './deck-r-context.mjs'

test('extractDeckRContext expands includes, keeps setup chunks, stages CSVs, and discovers sharedImage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-r-ctx-'))
  try {
    fs.mkdirSync(path.join(root, 'shared'), { recursive: true })
    fs.mkdirSync(path.join(root, 'decks', 'data'), { recursive: true })
    const runtimeDir = path.join(root, 'decks', 'lecture_files', 'libs', 'quarto-contrib', 'live-runtime')
    fs.mkdirSync(runtimeDir, { recursive: true })
    fs.writeFileSync(path.join(runtimeDir, 'bundle-shared.data.gz'), 'gz')
    fs.writeFileSync(path.join(runtimeDir, 'bundle-shared.js.metadata'), '{"gzip":true}')

    fs.writeFileSync(
      path.join(root, 'shared', 'common.qmd'),
      [
        '```{r}',
        '#| include: false',
        'library(tidyverse)',
        'groupa = "#F8766D"',
        'groupb = "#00BFC4"',
        '```',
      ].join('\n'),
    )
    fs.writeFileSync(
      path.join(root, 'decks', 'data', 'sample.csv'),
      'x,y\n1,10\n2,20\n',
    )
    fs.writeFileSync(
      path.join(root, 'decks', 'lecture.qmd'),
      [
        '{{< include /shared/common.qmd >}}',
        '```{r}',
        '#| label: load-data',
        'df = read.csv("data/sample.csv")',
        '```',
        '```{r}',
        '#| eval: false',
        'broken_never_run = stop("should not be included")',
        '```',
        '```{r}',
        'ggplot(df) + geom_point(aes(x=x, y=y))',
        '```',
      ].join('\n'),
    )

    const ctx = await extractDeckRContext({
      sourceRoot: root,
      docFile: 'decks/lecture.html',
    })
    assert.equal(ctx.chunks.length, 2, 'kept the two setup chunks and skipped eval:false + pure plot display')
    assert.equal(ctx.chunks[0].includes('groupa = "#F8766D"'), true)
    assert.equal(ctx.chunks[0].includes('library(tidyverse)'), false, 'rewrote library(tidyverse) for WebR')
    assert.equal(ctx.chunks[1].includes('read.csv("data/sample.csv")'), true)
    assert.equal(ctx.files.length, 1)
    assert.equal(ctx.files[0].path, 'data/sample.csv')
    assert.equal(Buffer.from(ctx.files[0].base64, 'base64').toString('utf8'), 'x,y\n1,10\n2,20\n')
    assert.deepEqual(ctx.sharedImage, {
      dataFile: 'bundle-shared.data.gz',
      metadataFile: 'bundle-shared.js.metadata',
    })

    const projCtx = await resolveProjectDeckRContext({
      projectDir: root,
      servedFile: 'decks/lecture.html',
    })
    assert.equal(projCtx.chunks.length, 2)
    assert.equal(projCtx.files.length, 1)
    assert.deepEqual(projCtx.sharedImage, {
      dataFile: 'bundle-shared.data.gz',
      metadataFile: 'bundle-shared.js.metadata',
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
