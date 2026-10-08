import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { assertQuartoOutputHasBody, outputPathFromStderr } from './build-quarto-root.mjs'

// Head-only HTML as a failed quarto render leaves one: metadata and scripts,
// no body element at all. Retaining this serves an empty document as a
// successful build, so the root compiler must reject it.
const BODYLESS_HTML = '<!DOCTYPE html><html><head><title>x</title>'
  + '<script src="q.js"></script></head>\n\n\n'

test('a rendered page with no body element fails the build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-body-'))
  try {
    const bad = join(dir, 'bad.html')
    writeFileSync(bad, BODYLESS_HTML)
    assert.throws(() => assertQuartoOutputHasBody(bad, 'chapters/x.qmd'), (error) => {
      assert.match(error.message, /rendered HTML has no <body> \(\d+ bytes at .*\)/)
      assert.ok(error.message.includes(bad))
      return true
    })
    // A real quarto page carries attributes on the tag; the check must accept
    // it rather than repeating a strict `<body>` match, which rejects every
    // healthy page.
    const good = join(dir, 'good.html')
    writeFileSync(good, '<!DOCTYPE html><html><head></head><body class="quarto-light"><p>x</p></body></html>')
    assert.doesNotThrow(() => assertQuartoOutputHasBody(good, 'chapters/x.qmd'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A zero-record report carries the exit status and both streams in the
// bounded message, and the raw streams plus status on the error itself.
test('a zero-record quarto report keeps the exit status and both streams', () => {
  const stderr = 'rendering...\ndone\n'
  const stdout = 'up-to-date, skipping\n'
  assert.throws(
    () => outputPathFromStderr(stderr, {
      projectDir: '/tmp/nowhere', root: 'homework/x.qmd',
      stdout, status: 0,
    }),
    (error) => {
      assert.match(error.message, /expected exactly one bare "Output created: <path>" record on stderr; found 0/)
      assert.ok(error.message.includes('exited with status 0'))
      assert.ok(error.message.includes('rendering...'))
      assert.ok(error.message.includes('up-to-date, skipping'))
      assert.equal(error.stderr, stderr)
      assert.equal(error.stdout, stdout)
      assert.equal(error.status, 0)
      return true
    },
  )
})

// Long streams must not flood the build log: the shared truncation marker
// stands between the kept head and tail in the message, while the raw
// stream on the error keeps the dropped middle.
test('a zero-record error truncates long streams with an explicit marker', () => {
  const long = `head-line\n${'x'.repeat(6000)}\ntail-line\n`
  assert.throws(
    () => outputPathFromStderr(long, { projectDir: '/tmp/nowhere', root: 'homework/x.qmd' }),
    (error) => {
      assert.ok(error.message.includes('found 0'))
      assert.ok(error.message.includes('\n…\n'))
      assert.ok(error.message.includes('head-line'))
      assert.ok(error.message.includes('tail-line'))
      assert.equal(error.stderr, long)
      assert.equal(error.stderr.length, long.length)
      return true
    },
  )
})

// The ordinary path is unchanged: one bare record resolves against the root's
// directory, and the reported file must exist.
test('a single reported record resolves to the rendered page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-record-'))
  try {
    const page = join(dir, 'x-solutions.html')
    writeFileSync(page, '<!DOCTYPE html><html><head></head><body><p>x</p></body></html>')
    const resolved = outputPathFromStderr('Output created: x-solutions.html\n', {
      projectDir: dir, root: 'x.qmd',
    })
    assert.equal(resolved, page)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
