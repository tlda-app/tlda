import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { markdownBasenameFallback, sourceChipFallbackTitle, titleFromMarkdown } from './markdown-title.mjs'
import { markdownProjectRootColumn } from '../server/lib/document-columns.mjs'

test('titleFromMarkdown prefers YAML frontmatter title over body headings and strips quotes/attributes', () => {
  assert.equal(
    titleFromMarkdown('---\ntitle: "Clean Slate Plan"\n---\n\n# Ignored Body Heading\n'),
    'Clean Slate Plan',
  )
  assert.equal(
    titleFromMarkdown("---\ntitle: 'Single Quoted Plan {#plan-id}'\n---\n\nProse.\n"),
    'Single Quoted Plan',
  )
  assert.equal(
    titleFromMarkdown('---\nauthor: skip\ntitle: Unquoted YAML Title\n---\n'),
    'Unquoted YAML Title',
  )
  // Empty YAML title falls through to # Heading
  assert.equal(
    titleFromMarkdown('---\ntitle: ""\n---\n\n# Fallback Heading {#sec-fallback}\n'),
    'Fallback Heading',
  )
})

test('titleFromMarkdown extracts first H1 heading without {#id} attributes and skips code fences', () => {
  const md = [
    '```sh',
    '# shell comment inside fence, not a heading',
    '```',
    '',
    '## Section Two Before H1',
    '',
    '# Clean Slate Architecture {#clean-slate-plan}',
    '',
    'Opening paragraph.',
  ].join('\n')
  assert.equal(titleFromMarkdown(md), 'Clean Slate Architecture')
})

test('titleFromMarkdown returns null when there is no YAML title or H1, and addMarkdownColumn falls back to stripped basename', async () => {
  const proseOnly = 'This is an arbitrary opening sentence that should never become the document title.\n\n## Subheading only\n'
  assert.equal(titleFromMarkdown(proseOnly), null)

  const root = mkdtempSync(join(tmpdir(), 'tlda-md-title-col-'))
  try {
    mkdirSync(join(root, 'notes'), { recursive: true })
    writeFileSync(join(root, 'notes', 'clean-slate-plan.md'), proseOnly, 'utf8')
    const col = await markdownProjectRootColumn('tlda', 'notes/clean-slate-plan.md', { srcDir: root })
    assert.ok(col)
    assert.equal(col.title, 'clean-slate-plan')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('source-chip click fallback uses stripped basename and never reads hover tooltip title="from /abs/path §sec"', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const chip = dom.window.document.createElement('span')
  chip.className = 'ref-chip-doc src-chip'
  chip.dataset.path = '/Users/skip/work/tlda/notes/clean-slate-plan.md'
  chip.dataset.section = 'overview'
  chip.setAttribute('title', 'from /Users/skip/work/tlda/notes/clean-slate-plan.md §overview')
  chip.textContent = '§overview'

  assert.equal(sourceChipFallbackTitle(chip.dataset.path, chip.textContent), 'clean-slate-plan')
  assert.equal(markdownBasenameFallback('docs/roadmap.markdown'), 'roadmap')

  const openTs = readFileSync(new URL('../src/shapes/fleet-chat-markdown-open.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(openTs, /getAttribute\(\s*['"]title['"]\s*\)/)
  assert.match(openTs, /sourceChipFallbackTitle\(chipPath,\s*mdChip\.textContent\)/)
})
