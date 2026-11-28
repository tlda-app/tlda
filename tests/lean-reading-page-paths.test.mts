// A page's reading names its companion by path. Pages stamped while
// companions lived in checks/<stem>/ keep opening, and a companion directly
// under checks/ is a companion too.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

;(globalThis as unknown as { DOMParser: unknown }).DOMParser = new JSDOM('').window.DOMParser
const { readingPage } = await import('../src/leanReading.ts')

const page = (path: string) => {
  const reading = {
    project: 'paper', root: 'letter.tex', target: 'letter', page: 1,
    revision: 'a'.repeat(40), sourceRevision: 'a'.repeat(40), input: 'b'.repeat(40), dvi: 'c'.repeat(64),
    entries: [{ path, sha256: 'd'.repeat(64), file: 'letter.tex', paperSha256: 'e'.repeat(64), label: 'thm:body', part: '',
      startLine: 1, endLine: 3, paperLine: 4, y: 12, anchor: 'theorem.1', status: 'matched' }],
  }
  return `<svg xmlns="http://www.w3.org/2000/svg"><metadata id="tlda-lean-reading">${JSON.stringify(reading)}</metadata></svg>`
}

test('a reading names a companion in a checks/ subfolder or directly under checks/', () => {
  assert.equal(readingPage('paper', page('checks/main/Reading.lean'))?.entries[0].path, 'checks/main/Reading.lean', 'an older page keeps its link')
  assert.equal(readingPage('paper', page('checks/Reading.lean'))?.entries[0].path, 'checks/Reading.lean')
  assert.equal(readingPage('paper', page('Reading.lean')), null, 'a Lean file outside checks/ is not a companion')
  assert.equal(readingPage('paper', page('checks/notes.md')), null)
})
