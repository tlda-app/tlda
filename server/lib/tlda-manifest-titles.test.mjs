/**
 * A page in `tlda-manifest.json` is titled by its own title block, never by
 * the book's sidebar. The sidebar lists every chapter in a `chapter-title`
 * span, so the index and a part page, whose own headings carry none, used to
 * take the first chapter's title.
 *
 * Real Quarto, rendering a book through the tlda project extension's own
 * post-render script.
 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { pageTitle } from '../../shared/page-title.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const quarto = ['/Applications/quarto/bin/quarto', '/usr/local/bin/quarto', '/opt/homebrew/bin/quarto'].find(existsSync)
const options = { skip: quarto ? false : 'Quarto is not installed on this machine', timeout: 180_000 }

test('index, part and chapter pages keep their own titles in a book with a sidebar', options, () => {
  const project = mkdtempSync(join(tmpdir(), 'tlda-manifest-titles-'))
  try {
    cpSync(join(ROOT, 'extensions/tlda/_extensions'), join(project, '_extensions'), { recursive: true })
    writeFileSync(join(project, '_quarto.yml'), [
      'project:',
      '  type: tlda',
      'book:',
      '  title: "Prediction, Inference, and Causality I"',
      '  chapters:',
      '    - index.qmd',
      '    - part: part1-one-sample.qmd',
      '      chapters:',
      '        - chapters/chapter-social-pressure-experiment.qmd',
      '        - chapters/chapter-sampling.qmd',
      '',
    ].join('\n'))
    writeFileSync(join(project, 'index.qmd'), '# Preface {.unnumbered}\n\nAbout the course.\n')
    writeFileSync(join(project, 'part1-one-sample.qmd'), '# One-Sample Problems\n\nThe first part.\n')
    mkdirSync(join(project, 'chapters'))
    writeFileSync(join(project, 'chapters/chapter-social-pressure-experiment.qmd'), '# The Social Pressure Experiment\n\nText.\n')
    writeFileSync(join(project, 'chapters/chapter-sampling.qmd'), '# Sampling\n\nText.\n')

    execFileSync(quarto, ['render'], { cwd: project, stdio: 'pipe' })

    // The defect's precondition: the sidebar on the index and the part page
    // does carry chapter 1's `chapter-title` span.
    for (const file of ['index.html', 'part1-one-sample.html']) {
      const html = readFileSync(join(project, '_book', file), 'utf8')
      assert.match(html, /class="chapter-title">The Social Pressure Experiment</, file)
    }
    const manifest = JSON.parse(readFileSync(join(project, '_book/tlda-manifest.json'), 'utf8'))
    const titles = Object.fromEntries(manifest.pages.map(page => [page.file, page.title]))
    // The publisher titles a newly posted book member with `pageTitle`; it
    // must name every rendered page exactly as the extension does.
    for (const page of manifest.pages) {
      assert.equal(pageTitle(readFileSync(join(project, '_book', page.file), 'utf8'), page.file), page.title, page.file)
    }
    assert.deepEqual(titles, {
      'index.html': 'Prediction, Inference, and Causality I',
      'part1-one-sample.html': 'One-Sample Problems',
      'chapters/chapter-social-pressure-experiment.html': 'The Social Pressure Experiment',
      'chapters/chapter-sampling.html': 'Sampling',
    })
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
