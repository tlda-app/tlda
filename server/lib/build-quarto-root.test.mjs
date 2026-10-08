import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { assertQuartoOutputHasBody } from './build-quarto-root.mjs'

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
