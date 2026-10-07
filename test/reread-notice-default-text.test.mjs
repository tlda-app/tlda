// Criterion 8: Skip's default notice text is byte-identical to the quote in
// docs/spec/reread-notice.md — diffed here, not eyeballed. The spec carries the
// quote as four `> ` lines; the default is those lines joined with spaces.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { DEFAULT_REREAD_NOTICE_TEXT } from '../shared/config.mjs'

test('DEFAULT_REREAD_NOTICE_TEXT matches the spec quote byte for byte', () => {
  const spec = readFileSync(new URL('../docs/spec/reread-notice.md', import.meta.url), 'utf8')
  const lines = spec.split('\n')
  const anchor = lines.findIndex(line => line.includes('must ship unparaphrased'))
  assert.notEqual(anchor, -1, 'anchor line vanished from the spec')
  const quoted = []
  for (const line of lines.slice(anchor + 1)) {
    if (line.startsWith('> ')) quoted.push(line.slice(2))
    else if (line.trim() === '' || line.startsWith('>')) continue
    else break
  }
  assert.equal(quoted.length, 4, `expected the 4-line quote, got ${quoted.length}: ${JSON.stringify(quoted)}`)
  assert.equal(DEFAULT_REREAD_NOTICE_TEXT, quoted.join(' '))
})
