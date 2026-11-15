import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withholdLeakingPages } from './preview-integration.mjs'

const SOLUTION = '<div class="callout callout-style-simple callout-solution no-icon callout-titled"><p>Answer</p></div>'

test('the Preview withholds a handout page carrying an undeclared solution and keeps every other page', async t => {
  const staging = mkdtempSync(join(tmpdir(), 'preview-withhold-'))
  t.after(() => rmSync(staging, { recursive: true, force: true }))
  mkdirSync(join(staging, 'book', 'exams'), { recursive: true })
  mkdirSync(join(staging, 'book', 'homework'), { recursive: true })
  mkdirSync(join(staging, 'book', 'chapters'), { recursive: true })
  writeFileSync(join(staging, 'book', 'exams', 'midterm-1.html'), `<html><body><p>Is your coworker right? Explain.</p>${SOLUTION}</body></html>`)
  writeFileSync(join(staging, 'book', 'homework', 'hw.html'), '<html><body><p>Question.</p></body></html>')
  writeFileSync(join(staging, 'book', 'homework', 'hw-solutions.html'), `<html><body>${SOLUTION}</body></html>`)
  writeFileSync(join(staging, 'book', 'homework', 'page-info.json'), JSON.stringify([{ file: 'hw-solutions.html', variant: 'solutions' }]))
  writeFileSync(join(staging, 'book', 'chapters', 'a.html'), '<html><body><p>Chapter.</p></body></html>')
  const logs = []
  const withheld = await withholdLeakingPages(staging, line => logs.push(line))
  assert.deepEqual(withheld, ['book/exams/midterm-1.html'])
  assert.equal(existsSync(join(staging, 'book', 'exams', 'midterm-1.html')), false)
  assert.equal(existsSync(join(staging, 'book', 'homework', 'hw.html')), true)
  assert.equal(existsSync(join(staging, 'book', 'homework', 'hw-solutions.html')), true, 'a declared solutions page is not the leak check\'s business')
  assert.equal(existsSync(join(staging, 'book', 'chapters', 'a.html')), true)
  assert.match(logs.join('\n'), /withheld book\/exams\/midterm-1\.html/)
})
