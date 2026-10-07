// getRereadNotice() resolution: defaults, partial blocks, and strict errors.
//
// daemon.yaml is re-read from disk on every call — only the directory is fixed
// at import — so one sandbox dir serves every case via rewrites.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'reread-config-'))
process.env.TLDA_CONFIG_DIR = dir

const {
  DEFAULT_REREAD_NOTICE_TEXT,
  DEFAULT_REREAD_NOTICE_SURFACES,
  DEFAULT_REREAD_NOTICE_EDIT_EXTENSIONS,
  getRereadNotice,
} = await import('./config.mjs')

function writeDaemon(yaml) {
  writeFileSync(join(dir, 'daemon.yaml'), yaml)
}

test('absent key resolves to Skip\u2019s test on both surfaces', () => {
  writeDaemon('statusScanSeconds: 3\n')
  const resolved = getRereadNotice()
  assert.equal(resolved.text, DEFAULT_REREAD_NOTICE_TEXT)
  assert.deepEqual(resolved.surfaces, ['chat', 'edit'])
  assert.deepEqual(resolved.editExtensions, ['qmd', 'md', 'tex', 'rmd'])
})

test('null block resolves to defaults', () => {
  writeDaemon('statusScanSeconds: 3\nrereadNotice:\n')
  const resolved = getRereadNotice()
  assert.equal(resolved.text, DEFAULT_REREAD_NOTICE_TEXT)
  assert.deepEqual(resolved.surfaces, ['chat', 'edit'])
})

test('empty text is the off signal and survives resolution', () => {
  writeDaemon('rereadNotice:\n  text: ""\n')
  const resolved = getRereadNotice()
  assert.equal(resolved.text, '')
  assert.deepEqual(resolved.surfaces, ['chat', 'edit'])
})

test('a full custom block resolves verbatim with normalized extensions', () => {
  writeDaemon([
    'rereadNotice:',
    '  text: "CUSTOM {amend} done"',
    '  surfaces: [chat]',
    '  editExtensions: [.QMD, md]',
    '',
  ].join('\n'))
  const resolved = getRereadNotice()
  assert.equal(resolved.text, 'CUSTOM {amend} done')
  assert.deepEqual(resolved.surfaces, ['chat'])
  assert.deepEqual(resolved.editExtensions, ['qmd', 'md'])
})

test('partial blocks default the rest; empty surfaces list is allowed', () => {
  writeDaemon('rereadNotice:\n  surfaces: []\n')
  const resolved = getRereadNotice()
  assert.equal(resolved.text, DEFAULT_REREAD_NOTICE_TEXT)
  assert.deepEqual(resolved.surfaces, [])
  assert.deepEqual(resolved.editExtensions, ['qmd', 'md', 'tex', 'rmd'])
})

test('resolved lists are copies, not the exported defaults', () => {
  writeDaemon('statusScanSeconds: 3\n')
  const resolved = getRereadNotice()
  assert.notEqual(resolved.surfaces, DEFAULT_REREAD_NOTICE_SURFACES)
  resolved.surfaces.push('chat')
  resolved.editExtensions.push('chat')
  assert.deepEqual(getRereadNotice().surfaces, ['chat', 'edit'])
  assert.deepEqual(DEFAULT_REREAD_NOTICE_EDIT_EXTENSIONS, ['qmd', 'md', 'tex', 'Rmd'])
})

test('malformed blocks throw with the reason in the message', () => {
  const cases = [
    ['rereadNotice: 5\n', /rereadNotice must be an object, got number/],
    ['rereadNotice: [a]\n', /rereadNotice must be an object, got array/],
    ['rereadNotice:\n  text: 5\n', /rereadNotice\.text must be a string, got number/],
    ['rereadNotice:\n  surfaces: chat\n', /rereadNotice\.surfaces must be a list/],
    ['rereadNotice:\n  surfaces: [chat, pager]\n', /rereadNotice\.surfaces must be "chat" and\/or "edit", got "pager"/],
    ['rereadNotice:\n  editExtensions: qmd\n', /rereadNotice\.editExtensions must be a list of extensions/],
    ['rereadNotice:\n  editExtensions: [5]\n', /rereadNotice\.editExtensions entries must be nonempty strings, got 5/],
    ['rereadNotice:\n  editExtensions: [""]\n', /rereadNotice\.editExtensions entries must be nonempty strings, got ""/],
    ['rereadNotice:\n  editExtensions: ["."]\n', /rereadNotice\.editExtensions entries must be nonempty strings, got "\."/],
  ]
  for (const [yaml, pattern] of cases) {
    writeDaemon(yaml)
    assert.throws(() => getRereadNotice(), pattern, yaml)
  }
})

test('the default is one line with a straight apostrophe', () => {
  assert.equal(DEFAULT_REREAD_NOTICE_TEXT.includes('\n'), false)
  assert.equal(DEFAULT_REREAD_NOTICE_TEXT.includes('Here\x27s'), true)
  assert.match(DEFAULT_REREAD_NOTICE_TEXT, /^before you commit to sending a message/)
  assert.match(DEFAULT_REREAD_NOTICE_TEXT, /chat history\.$/)
})
