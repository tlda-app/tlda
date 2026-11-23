'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { problems, pdfWarnings } = require('../src/submission')

const handout = fs.readFileSync(path.join(__dirname, '../../../tests/fixtures/week0-homework.handout.qmd'), 'utf8')
const BOX = /(::: \{#ans-exr-properties-1 \.callout-answer\}\n\n\*\(your answer here\)\*\n)/
const withPdf = (source, reference) => source.replace(BOX, `$1\n${reference}\n`)

test('a PDF shown in an answer box and present beside the document raises nothing', () => {
  const source = withPdf(handout, '<embed src="hw0%20ex.pdf" />')
  assert.deepEqual(pdfWarnings(source, name => name === 'hw0 ex.pdf', ['hw0 ex.pdf']), [])
  assert.deepEqual(problems(source, () => true), [])
})

test('a PDF the document shows but the folder lacks is a warning, not a refusal', () => {
  for (const reference of ['<embed src="scan.pdf" />', '![](scan.pdf)']) {
    const source = withPdf(handout, reference)
    const warned = pdfWarnings(source, () => false, [])
    assert.equal(warned.length, 1, reference)
    assert.match(warned[0], /PDF that is not in the homework folder: scan\.pdf/)
    assert.deepEqual(problems(source, () => false), [], `${reference} must not stop the hand-in`)
  }
})

test('a PDF in the folder that no answer box shows is a warning', () => {
  const warned = pdfWarnings(handout, () => true, ['ex3.pdf'])
  assert.equal(warned.length, 1)
  assert.match(warned[0], /^ex3\.pdf is in the homework folder, but no answer box shows it/)
  // Shown in the narrative, outside every answer box, is still not an answer.
  const outside = handout.replace('## Properties\n', '## Properties\n\n<embed src="ex3.pdf" />\n')
  assert.notEqual(outside, handout)
  assert.equal(pdfWarnings(outside, () => true, ['ex3.pdf']).length, 1)
  assert.deepEqual(pdfWarnings(withPdf(handout, '<embed src="ex3.pdf" />'), () => true, ['ex3.pdf']), [])
})

test('an image reached outside the homework folder is reported even though it exists', () => {
  for (const reference of ['../Downloads/photo.png', '/Users/student/Downloads/photo.png', 'img/../../photo.png']) {
    const found = problems(withPdf(handout, `![](${reference})`), () => true)
    assert.equal(found.length, 1, reference)
    assert.match(found[0], /outside the homework folder/)
  }
  assert.deepEqual(problems(withPdf(handout, '![](img/photo.png)'), () => true), [])
})
