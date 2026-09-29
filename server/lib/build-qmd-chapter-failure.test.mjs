import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { renderOneChapter } from './incremental-qmd-build.mjs'

/**
 * A stub quarto, so the failure under test is a render that failed rather
 * than a render nobody ran. It writes the chapter's HTML into `_book/` the
 * way an in-project component render does. `mode` selects the failure:
 * `refuse` exits without touching the output; `clobber` truncates it first,
 * the way a render dying mid-write does.
 */
function stubQuarto(root, broken, mode = 'refuse') {
  const path = join(root, 'quarto-stub')
  writeFileSync(path, [
    '#!/bin/sh',
    '# args: render <file>',
    'file="$2"',
    `if [ "$file" = "${broken}" ]; then`,
    '  out="_book/${file%.qmd}.html"',
    mode === 'clobber' ? '  printf \'TRUNCATED MID-WRITE\' > "$out"' : '  :',
    '  echo "ERROR: R execution failed" >&2',
    '  exit 1',
    'fi',
    'out="_book/${file%.qmd}.html"',
    'mkdir -p "$(dirname "$out")"',
    'printf \'<html><head><title>Good</title></head><body><h1>Good</h1></body></html>\' > "$out"',
    '',
  ].join('\n'))
  chmodSync(path, 0o755)
  return path
}

function chapterTree(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(root, 'chapters'), { recursive: true })
  mkdirSync(join(root, '_book', 'chapters'), { recursive: true })
  writeFileSync(join(root, 'chapters', 'one.qmd'), '# One\n')
  return root
}

// Failing to render a page is not the page ceasing to exist. Measured
// 2026-09-29: a disk-full whole-book rebuild wrote a failure stub over every
// standing chapter and published the stubs. A failed chapter keeps serving
// its last good render; the stub is only for a chapter that never rendered.
test('a chapter that fails to render keeps its standing page', async () => {
  const root = chapterTree('tlda-qmd-chapter-failure-')
  try {
    const broken = 'chapters/one.qmd'
    writeFileSync(join(root, '_book', 'chapters', 'one.html'), '<html>the last good chapter</html>')

    const log = []
    const result = await renderOneChapter(stubQuarto(root, broken), root, broken, line => log.push(String(line)))

    assert.equal(result.ok, false)
    assert.equal(result.keptStanding, true)
    assert.equal(
      readFileSync(join(root, '_book', 'chapters', 'one.html'), 'utf8'),
      '<html>the last good chapter</html>',
      'the failed render must not touch the standing page',
    )
    assert.equal(result.page.working, false)
    assert.match(result.page.error, /R execution failed/)
    assert.equal(result.page.file, '_book/chapters/one.html')

    const marked = log.filter(line => line.startsWith('[build] '))
    assert.equal(marked.length, 1, `expected one [build] line, got ${JSON.stringify(log)}`)
    assert.match(marked[0], /chapters\/one\.qmd/)
    assert.match(marked[0], /R execution failed/)
    assert.match(marked[0], /still (being )?served/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a chapter that fails mid-write gets its standing page restored', async () => {
  const root = chapterTree('tlda-qmd-chapter-clobber-')
  try {
    const broken = 'chapters/one.qmd'
    writeFileSync(join(root, '_book', 'chapters', 'one.html'), '<html>the last good chapter</html>')

    const log = []
    const result = await renderOneChapter(stubQuarto(root, broken, 'clobber'), root, broken, line => log.push(String(line)))

    assert.equal(result.ok, false)
    assert.equal(result.keptStanding, true)
    assert.equal(
      readFileSync(join(root, '_book', 'chapters', 'one.html'), 'utf8'),
      '<html>the last good chapter</html>',
      'a truncated write must be restored from what stood before the render',
    )
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a chapter that never rendered serves the honest stub', async () => {
  const root = chapterTree('tlda-qmd-chapter-first-failure-')
  try {
    const broken = 'chapters/one.qmd'

    const log = []
    const result = await renderOneChapter(stubQuarto(root, broken), root, broken, line => log.push(String(line)))

    assert.equal(result.ok, false)
    assert.equal(result.keptStanding, false)
    const stub = readFileSync(join(root, '_book', 'chapters', 'one.html'), 'utf8')
    assert.match(stub, /tlda-build-failure/)
    assert.match(stub, /R execution failed/)
    assert.equal(result.page.working, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a chapter that renders reports its page', async () => {
  const root = chapterTree('tlda-qmd-chapter-success-')
  try {
    const good = 'chapters/one.qmd'

    const result = await renderOneChapter(stubQuarto(root, 'chapters/other.qmd'), root, good, () => {})

    assert.equal(result.ok, true)
    assert.equal(result.page.working, true)
    assert.equal(result.page.file, '_book/chapters/one.html')
    assert.ok(existsSync(join(root, '_book', 'chapters', 'one.html')))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
