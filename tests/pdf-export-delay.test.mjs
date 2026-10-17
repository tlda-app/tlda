import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Strict tldraw export fails the whole preparation after `maxExportDelayMs`
// (default 5000). Both editors that render a page or recording for the marked
// PDF must be mounted with the longer deadline.
const read = path => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('the PDF export deadline is longer than tldraw\'s 5 s default', () => {
  assert.match(read('sticky/playerEditors.ts'), /PDF_EXPORT_OPTIONS = \{ maxExportDelayMs: 60000 \}/)
})

test('the section editor and the nested player editor receive it', () => {
  for (const file of ['classroom/OwnAssignmentPdfButton.tsx', 'shapes/AvStickyBody.tsx']) {
    const source = read(file)
    assert.match(source, /<Tldraw[^>]*[\s\S]*?options=\{PDF_EXPORT_OPTIONS\}/, file)
    assert.match(source, /import \{[^}]*PDF_EXPORT_OPTIONS[^}]*\} from '..\/sticky\/playerEditors'/, file)
  }
})
