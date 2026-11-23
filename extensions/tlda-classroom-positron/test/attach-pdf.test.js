'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { mockVscode, withVscode } = require('./vscode-mock')

const handout = fs.readFileSync(path.join(__dirname, '../../../tests/fixtures/week0-homework.handout.qmd'), 'utf8')
const boxLine = handout.split('\n').findIndex(line => line.includes('#ans-exr-properties-1')) + 2
const headingLine = handout.split('\n').indexOf('## Properties')

function homework(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-attach-pdf-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const qmd = path.join(root, 'hw', 'week0.qmd')
  fs.mkdirSync(path.dirname(qmd))
  fs.writeFileSync(qmd, handout)
  const scan = path.join(root, 'Downloads', 'my scan.pdf')
  fs.mkdirSync(path.dirname(scan))
  fs.writeFileSync(scan, '%PDF-1.4 student scan')
  return { qmd, scan }
}

function sourceEditor(vscode, qmd, line) {
  let text = fs.readFileSync(qmd, 'utf8')
  vscode.window.activeTextEditor = {
    document: { fileName: qmd, uri: { fsPath: qmd }, getText: () => text },
    selection: { active: { line } },
    async edit(build) {
      build({ insert(position, inserted) {
        vscode.calls.edits.push({ position, inserted })
        const lines = text.split('\n')
        lines[position.line] = lines[position.line].slice(0, position.character) + inserted + lines[position.line].slice(position.character)
        text = lines.join('\n')
      } })
      return true
    },
  }
  return () => text
}

test('Attach PDF is an editor-title button on a .qmd', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'))
  assert.ok(manifest.contributes.commands.some(item => item.command === 'tldaClassroom.attachPdf' && item.title === 'Attach PDF'))
  assert.ok(manifest.contributes.menus['editor/title'].some(item => item.command === 'tldaClassroom.attachPdf' && item.when === 'resourceExtname == .qmd'))
})

test('Attach PDF copies the file beside the document and shows it in the answer box at the cursor', async t => {
  const { qmd, scan } = homework(t)
  const vscode = mockVscode()
  vscode.window.showOpenDialog = async () => { vscode.calls.dialogs++; return [{ fsPath: scan }] }
  const text = sourceEditor(vscode, qmd, boxLine)
  const { loaded: [{ attachPdf }], restore } = withVscode(vscode, ['attach-pdf'])
  try { await attachPdf() } finally { restore() }
  assert.equal(fs.readFileSync(path.join(path.dirname(qmd), 'my scan.pdf'), 'utf8'), '%PDF-1.4 student scan')
  assert.equal(vscode.calls.edits.length, 1)
  const { strayAnswers, answerBoxAt, pdfWarnings } = require('../src/submission')
  const lines = text().split('\n')
  const at = lines.indexOf('<embed src="my%20scan.pdf" />')
  assert.equal(answerBoxAt(text(), at).id, 'ans-exr-properties-1')
  assert.deepEqual(pdfWarnings(text(), name => fs.existsSync(path.join(path.dirname(qmd), name)), ['my scan.pdf']), [])
  assert.deepEqual(strayAnswers(text(), handout), [])
  assert.match(vscode.calls.info.at(-1), /^Attached my scan\.pdf to exr-properties-1/)
})

test('Attach PDF outside an answer box says so and attaches nothing', async t => {
  const { qmd } = homework(t)
  const vscode = mockVscode()
  sourceEditor(vscode, qmd, headingLine)
  const { loaded: [{ attachPdf, OUTSIDE }], restore } = withVscode(vscode, ['attach-pdf'])
  try { await attachPdf() } finally { restore() }
  assert.deepEqual(vscode.calls.info, [OUTSIDE])
  assert.equal(vscode.calls.dialogs, 0)
  assert.equal(vscode.calls.edits.length, 0)
  assert.deepEqual(fs.readdirSync(path.dirname(qmd)), ['week0.qmd'])
})

function visualTab(vscode, qmd) {
  let text = fs.readFileSync(qmd, 'utf8')
  const uri = { fsPath: qmd }
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: { uri, viewType: 'quarto.visualEditor' } }
  vscode.workspace.openTextDocument = async opened => {
    assert.equal(opened, uri)
    return { fileName: qmd, uri, getText: () => text }
  }
  vscode.workspace.applyEdit = async edit => {
    for (const { uri: target, position, inserted } of edit.inserts) {
      assert.equal(target, uri)
      vscode.calls.edits.push({ position, inserted })
      const lines = text.split('\n')
      lines[position.line] = lines[position.line].slice(0, position.character) + inserted + lines[position.line].slice(position.character)
      text = lines.join('\n')
    }
    return true
  }
  return () => text
}

test('Attach PDF in visual mode asks which answer box, and puts the PDF in the one picked', async t => {
  const { qmd, scan } = homework(t)
  const vscode = mockVscode()
  const text = visualTab(vscode, qmd)
  let offered
  vscode.window.showQuickPick = async items => { offered = items; return items.find(item => item.box.id === 'ans-exr-properties-1') }
  vscode.window.showOpenDialog = async () => { vscode.calls.dialogs++; return [{ fsPath: scan }] }
  const { loaded: [{ attachPdf }], restore } = withVscode(vscode, ['attach-pdf'])
  try { await attachPdf() } finally { restore() }
  const ids = handout.match(/#ans-[A-Za-z0-9_-]+/g).map(id => id.slice(1))
  assert.deepEqual(offered.map(item => item.box.id), ids, 'every answer box is offered, in document order')
  const picked = offered.find(item => item.box.id === 'ans-exr-properties-1')
  assert.equal(picked.label, 'ans-exr-properties-1')
  assert.equal(picked.description, 'Properties')
  assert.equal(offered.find(item => item.box.id === 'ans-exr-calculations-1').description, 'Calculations')
  assert.equal(fs.readFileSync(path.join(path.dirname(qmd), 'my scan.pdf'), 'utf8'), '%PDF-1.4 student scan')
  assert.equal(vscode.calls.edits.length, 1)
  const { answerBoxAt } = require('../src/submission')
  const at = text().split('\n').indexOf('<embed src="my%20scan.pdf" />')
  assert.equal(answerBoxAt(text(), at).id, 'ans-exr-properties-1')
  assert.match(vscode.calls.info.at(-1), /^Attached my scan\.pdf to exr-properties-1/)
})

test('cancelling the answer-box pick in visual mode attaches nothing', async t => {
  const { qmd } = homework(t)
  const vscode = mockVscode()
  visualTab(vscode, qmd)
  vscode.window.showQuickPick = async () => undefined
  const { loaded: [{ attachPdf }], restore } = withVscode(vscode, ['attach-pdf'])
  try { await attachPdf() } finally { restore() }
  assert.equal(vscode.calls.dialogs, 0)
  assert.equal(vscode.calls.edits.length, 0)
  assert.deepEqual(fs.readdirSync(path.dirname(qmd)), ['week0.qmd'])
})

test('dropping a PDF into an answer box in source mode copies it and shows it there', async t => {
  const { qmd, scan } = homework(t)
  const vscode = mockVscode()
  let provider
  vscode.languages.registerDocumentDropEditProvider = (_selector, registered) => { provider = registered; return { dispose() {} } }
  const { loaded: [images], restore } = withVscode(vscode, ['images'])
  try {
    images.register({ subscriptions: [] })
    const document = { uri: { fsPath: qmd }, getText: () => handout }
    const transfer = { get: () => ({ asString: async () => `file://${scan}` }) }
    const dropped = await provider.provideDocumentDropEdits(document, { line: boxLine }, transfer)
    assert.equal(dropped.insertText, '<embed src="my%20scan.pdf" />')
    assert.ok(fs.existsSync(path.join(path.dirname(qmd), 'my scan.pdf')))
    fs.rmSync(path.join(path.dirname(qmd), 'my scan.pdf'))
    assert.equal(await provider.provideDocumentDropEdits(document, { line: headingLine }, transfer), undefined)
    assert.deepEqual(fs.readdirSync(path.dirname(qmd)), ['week0.qmd'])
    assert.equal(vscode.calls.info.length, 1)
  } finally { restore() }
})
