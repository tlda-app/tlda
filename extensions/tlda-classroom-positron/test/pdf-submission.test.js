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

test('a PDF in image form that the folder lacks is a refusal, as before', () => {
  const source = withPdf(handout, '![](scan.pdf)')
  assert.notEqual(source, handout)
  const found = problems(source, () => false)
  assert.equal(found.length, 1)
  assert.match(found[0], /references an image that is not beside the document: scan\.pdf/)
  assert.deepEqual(pdfWarnings(source, () => false, []), [], 'a refusing reference must not also warn')
})

test('an attached PDF that went missing is a warning, not a refusal', () => {
  const source = withPdf(handout, '<embed src="scan.pdf" />')
  const warned = pdfWarnings(source, () => false, [])
  assert.equal(warned.length, 1)
  assert.match(warned[0], /PDF that is not in the homework folder: scan\.pdf/)
  assert.deepEqual(problems(source, () => false), [], 'a missing embed must not stop the hand-in')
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

test('Zip for submission stops on a missing PDF image and offers the anyway override', async t => {
  const { mockVscode, withVscode } = require('./vscode-mock')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-pdf-refusal-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const qmd = path.join(root, 'week0.qmd')
  fs.writeFileSync(qmd, withPdf(handout, '![](scan.pdf)'))
  const vscode = mockVscode()
  vscode.window.activeTextEditor = { document: { fileName: qmd } }
  let modal = null
  vscode.window.showWarningMessage = async (message, options, ...buttons) => {
    modal = { message, detail: options?.detail, buttons }
    return undefined
  }
  const runs = {}
  vscode.commands.registerCommand = (name, run) => { runs[name] = run; return { dispose() {} } }
  const stored = new Map()
  const context = { subscriptions: [], globalState: { get: key => stored.get(key), update: async (key, value) => { stored.set(key, value) } } }
  const { loaded: [extension], restore } = withVscode(vscode, ['extension'])
  try {
    extension.activate(context)
    await runs['tldaClassroom.zipForSubmission']()
  } finally { restore() }
  assert.ok(modal, 'a missing PDF image must stop the hand-in with a modal')
  assert.match(modal.message, /would stop this being marked/)
  assert.match(modal.detail, /not beside the document: scan\.pdf/)
  assert.deepEqual(modal.buttons, ['Zip anyway'], 'the explicit override stays')
  assert.deepEqual(fs.readdirSync(root), ['week0.qmd'], 'declining the override writes no zip')
})
