/**
 * Quarto's build output attributed to the document that produced it.
 *
 * A whole-book render is one process for many documents, and quarto narrates
 * it with per-document markers (`[2/3] chapters/foo.qmd`) that the log used to
 * pass through raw — ANSI colour, `\r` prefixes, and no statement of which
 * document the lines between two markers belong to. On a 48-page book that is
 * a wall attributable to nothing. These tests pin the attribution: markers
 * split the stream, every line names its document, and a line with no document
 * says so instead of borrowing a filename.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  childFailureDetail,
  logAttributedQuartoOutput,
  parseQuartoDocMarker,
  quartoFailingDocFromOutput,
  stripAnsiForLog,
} from './build-qmd.mjs'
import {
  closeProjectStore,
  createProject,
  extractBuildErrors,
  initProjectStore,
  parseQmdWarnLine,
  setProjectPathOverride,
} from './project-store.mjs'

const ANSI = '\u001b'

test('ANSI colour and carriage returns are stripped for the log', () => {
  assert.equal(
    stripAnsiForLog(`${ANSI}[1m${ANSI}[34m\r[1/3] index.qmd${ANSI}[39m${ANSI}[22m`),
    '[1/3] index.qmd',
  )
  assert.equal(stripAnsiForLog(`${ANSI}[33mWARN: x${ANSI}[39m   `), 'WARN: x')
  assert.equal(stripAnsiForLog(null), '')
})

test('only a .qmd progress marker promotes a line to a document', () => {
  assert.deepEqual(parseQuartoDocMarker('[2/3] chapters/foo.qmd'), {
    index: 2, total: 3, doc: 'chapters/foo.qmd',
  })
  // Engine progress names a chunk, not a document.
  assert.equal(parseQuartoDocMarker('2/3 [unnamed-chunk-1]'), null)
  assert.equal(parseQuartoDocMarker('WARN: Unable to resolve link target: x.qmd'), null)
  assert.equal(parseQuartoDocMarker('Output created: _book/index.html'), null)
  assert.equal(parseQuartoDocMarker(''), null)
})

test('a whole-book render attributes every line to its marked document', () => {
  const lines = []
  logAttributedQuartoOutput(
    {
      stdout: '',
      stderr: [
        `${ANSI}[1m${ANSI}[34m\r[1/3] index.qmd${ANSI}[39m${ANSI}[22m`,
        `${ANSI}[33mWARN: Unable to resolve link target: chapters/other.qmd${ANSI}[39m`,
        `${ANSI}[1m${ANSI}[34m\r[2/3] chapters/foo.qmd${ANSI}[39m${ANSI}[22m`,
        'processing file: foo.qmd',
        `${ANSI}[1m${ANSI}[34m\r[3/3] chapters/bar.qmd${ANSI}[39m${ANSI}[22m`,
        'Output created: _book/index.html',
      ].join('\n'),
    },
    (line) => lines.push(line),
    { wholeProject: true, mainFile: 'index.qmd' },
  )
  assert.deepEqual(lines, [
    '[qmd] index.qmd: [1/3]',
    '[qmd] index.qmd: WARN: Unable to resolve link target: chapters/other.qmd',
    '[qmd] chapters/foo.qmd: [2/3]',
    '[qmd] chapters/foo.qmd: processing file: foo.qmd',
    '[qmd] chapters/bar.qmd: [3/3]',
    // After [3/3] the per-document sequence is over: book-level output, not
    // chapter 3's, so it is marked unattributed rather than hung on the last
    // chapter quarto happened to name.
    '[qmd] unattributed (whole-book render via index.qmd): Output created: _book/index.html',
  ])
})

test('lines before any marker say unattributed and name the render', () => {
  const lines = []
  logAttributedQuartoOutput(
    { stdout: 'quarto 1.9.38 starting up', stderr: '' },
    (line) => lines.push(line),
    { wholeProject: true, mainFile: 'index.qmd' },
  )
  assert.deepEqual(lines, [
    '[qmd] unattributed (whole-book render via index.qmd): quarto 1.9.38 starting up',
  ])
})

test('a marker in one stream is not evidence about the other stream', () => {
  const lines = []
  logAttributedQuartoOutput(
    {
      stdout: 'a line on stdout',
      stderr: '[1/1] chapters/foo.qmd',
    },
    (line) => lines.push(line),
    { wholeProject: true, mainFile: 'index.qmd' },
  )
  assert.deepEqual(lines, [
    '[qmd] unattributed (whole-book render via index.qmd): a line on stdout',
    '[qmd] chapters/foo.qmd: [1/1]',
  ])
})

test('a single-file render attributes everything to its target', () => {
  const lines = []
  logAttributedQuartoOutput(
    { stdout: 'pandoc\n  to: html', stderr: 'WARN: something' },
    (line) => lines.push(line),
    { wholeProject: false, mainFile: 'chapters/foo.qmd' },
  )
  assert.deepEqual(lines, [
    '[qmd] chapters/foo.qmd: pandoc',
    '[qmd] chapters/foo.qmd: to: html',
    '[qmd] chapters/foo.qmd: WARN: something',
  ])
})

test('a failed whole-book render names the document it died in', () => {
  const error = {
    code: 1,
    stderr: '[1/3] index.qmd\n[2/3] chapters/foo.qmd\nError:\n! boom\nQuitting from foo.qmd',
    stdout: '',
  }
  assert.equal(quartoFailingDocFromOutput(error), 'chapters/foo.qmd')
})

test('no marker means not identified, never a borrowed filename', () => {
  assert.equal(quartoFailingDocFromOutput({ code: 1, stderr: 'quarto: command not found', stdout: '' }), null)
  assert.equal(quartoFailingDocFromOutput({ code: 1 }), null)
})

test('a reported failure carries no ANSI escape codes', () => {
  const detail = childFailureDetail({
    code: 1,
    stderr: `${ANSI}[31mError:\n! boom${ANSI}[39m`,
  })
  assert.match(detail, /! boom/)
  assert.doesNotMatch(detail, /\u001b/)
})

test('warning lines parse with their document, or honestly without one', () => {
  assert.deepEqual(
    parseQmdWarnLine('[qmd] chapters/foo.qmd: WARN: Unable to resolve link target: x.qmd'),
    { message: 'chapters/foo.qmd: WARN: Unable to resolve link target: x.qmd', file: 'chapters/foo.qmd', line: null },
  )
  // Pre-attribution logs carry no document and must not borrow one.
  assert.deepEqual(
    parseQmdWarnLine(`[qmd] ${ANSI}[33mWARN: old line${ANSI}[39m`),
    { message: 'WARN: old line', file: null, line: null },
  )
  assert.deepEqual(
    parseQmdWarnLine('[qmd] unattributed (whole-book render via index.qmd): WARN: book-level'),
    { message: 'unattributed (whole-book render via index.qmd): WARN: book-level', file: null, line: null },
  )
  assert.equal(parseQmdWarnLine('[qmd] chapters/foo.qmd: rendered in 5ms'), null)
  assert.equal(parseQmdWarnLine('[qmd] chapters/foo.qmd: [1/3]'), null)
  assert.equal(parseQmdWarnLine('[build] something WARN: not a warning line'), null)
})

test('a qmd build surfaces its warnings with files on build/errors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-warn-extract-'))
  await initProjectStore(root)
  t.after(async () => {
    setProjectPathOverride('book')
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'book', mainFile: 'index.qmd', format: 'qmd' })
  writeFileSync(join(root, 'book', 'build.log'), [
    '[qmd] quarto render',
    '[qmd] index.qmd: [1/2]',
    '[qmd] index.qmd: WARN: Unable to resolve link target: chapters/other.qmd',
    '[qmd] chapters/foo.qmd: [2/2]',
    '[qmd] book: rendered tlda project with 2 chapter(s) and 0 deck(s)',
    '',
  ].join('\n'))

  const result = await extractBuildErrors('book')
  assert.equal(result.logMissing, false)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.warnings, [
    {
      message: 'index.qmd: WARN: Unable to resolve link target: chapters/other.qmd',
      file: 'index.qmd',
      line: null,
    },
  ])
})

test('a warning after a failure closes the failure entry instead of joining it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-warn-close-'))
  await initProjectStore(root)
  t.after(async () => {
    setProjectPathOverride('book')
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'book', mainFile: 'index.qmd', format: 'qmd' })
  writeFileSync(join(root, 'book', 'build.log'), [
    '[build] chapters/foo.qmd: failed independently: quarto render failed for chapters/foo.qmd: exited with status 1. Its last output was:',
    'stderr:',
    'Error: boom',
    '[qmd] chapters/bar.qmd: WARN: a later warning',
    '',
  ].join('\n'))

  const result = await extractBuildErrors('book')
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].message, /chapters\/foo\.qmd: failed independently/)
  assert.match(result.errors[0].message, /Error: boom/)
  assert.doesNotMatch(result.errors[0].message, /later warning/)
  assert.deepEqual(result.warnings, [
    { message: 'chapters/bar.qmd: WARN: a later warning', file: 'chapters/bar.qmd', line: null },
  ])
})
