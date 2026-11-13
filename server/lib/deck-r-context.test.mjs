import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractDeckRContext, resolveProjectDeckRContext } from './deck-r-context.mjs'

test('extractDeckRContext expands root-relative includes, stages CSV/source/list.files, filters chunks, and guards library()', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-r-ctx-'))
  try {
    fs.mkdirSync(path.join(root, 'shared', 'pkg', 'R'), { recursive: true })
    fs.mkdirSync(path.join(root, 'decks', 'data'), { recursive: true })
    const runtimeDir = path.join(root, 'decks', 'lecture_files', 'libs', 'quarto-contrib', 'live-runtime')
    fs.mkdirSync(runtimeDir, { recursive: true })
    fs.writeFileSync(path.join(runtimeDir, 'bundle-shared.data.gz'), 'gz')
    fs.writeFileSync(path.join(runtimeDir, 'bundle-shared.js.metadata'), '{"gzip":true}')

    fs.writeFileSync(path.join(root, 'shared', 'helpers.R'), 'helper_fn <- function(x) x + 1\n')
    fs.writeFileSync(path.join(root, 'shared', 'pkg', 'R', 'alpha.R'), 'alpha_fn <- function() 42\n')
    fs.writeFileSync(path.join(root, 'shared', 'pkg', 'R', 'beta.r'), 'beta_fn <- function() 99\n')

    fs.writeFileSync(
      path.join(root, 'shared', 'common.qmd'),
      [
        '```{r}',
        '#| include: false',
        'library(tidyverse)',
        'library(scales)',
        'source("shared/helpers.R")',
        'for (f in sort(list.files("shared/pkg/R", pattern = "[.][Rr]$", full.names = TRUE))) source(f)',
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
        '{{< include shared/common.qmd >}}',
        '```{r}',
        '#| label: load-data',
        'df = read.csv("data/sample.csv")',
        '```',
        '```{webr}',
        '#| include: false',
        'webr_setup_val = 123',
        '```',
        '```{webr}',
        '#| label: interactive-exercise',
        'sim_draws = replicate(10000, mean(rnorm(10)))',
        '```',
        '```{r}',
        '#| fig-width: 7',
        '#| fig-height: 4',
        'p_slide = ggplot(df) + geom_point(aes(x=x, y=y))',
        'p_slide',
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
    assert.equal(
      ctx.chunks.length,
      3,
      'kept shared setup chunk, data-loading {r} chunk, and include:false {webr} chunk while skipping fig-width {r}, interactive {webr}, eval:false, and pure plot chunks',
    )
    assert.equal(ctx.chunks[0].includes('groupa = "#F8766D"'), true)
    assert.equal(ctx.chunks[0].includes('library(tidyverse)'), false, 'rewrote library(tidyverse) for WebR')
    assert.equal(
      ctx.chunks[0].includes(
        'if (requireNamespace("scales", quietly = TRUE)) suppressPackageStartupMessages(library("scales", character.only = TRUE))',
      ),
      true,
      'rewrote library(scales) to requireNamespace guard',
    )
    assert.equal(ctx.chunks[1].includes('read.csv("data/sample.csv")'), true)
    assert.equal(ctx.chunks[2].includes('webr_setup_val = 123'), true)

    const filePaths = ctx.files.map(f => f.path).sort()
    assert.deepEqual(filePaths, [
      'data/sample.csv',
      'shared/helpers.R',
      'shared/pkg/R/alpha.R',
      'shared/pkg/R/beta.r',
    ])
    const sampleFile = ctx.files.find(f => f.path === 'data/sample.csv')
    assert.equal(Buffer.from(sampleFile.base64, 'base64').toString('utf8'), 'x,y\n1,10\n2,20\n')
    assert.deepEqual(ctx.sharedImage, {
      dataFile: 'bundle-shared.data.gz',
      metadataFile: 'bundle-shared.js.metadata',
    })

    const projCtx = await resolveProjectDeckRContext({
      projectDir: root,
      servedFile: 'decks/lecture.html',
    })
    assert.equal(projCtx.chunks.length, 3)
    assert.equal(projCtx.files.length, 4)
    assert.deepEqual(projCtx.sharedImage, {
      dataFile: 'bundle-shared.data.gz',
      metadataFile: 'bundle-shared.js.metadata',
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
