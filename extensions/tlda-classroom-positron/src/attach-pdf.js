'use strict'
const vscode = require('vscode')
const fs = require('fs')
const path = require('path')
const { placeBesideDocument } = require('./images')
const { answerBoxAt } = require('./submission')

// A PDF reaches the grader as markable pages only from inside an answer box:
// the marking copy turns each `<embed src="….pdf">` in the received page into
// page images where it sits. One left loose in the folder is in the archive and
// on nobody's screen.
//
// Raw HTML rather than `![](….pdf)`: pandoc writes both as `<embed>`, but only
// the raw tag is passed through Quarto untouched. It must close itself: a bare
// `<embed …>` on its own line makes pandoc drop the answer box around it.
function pdfReference(name) {
  return `<embed src="${encodeURI(name).replace(/&/g, '%26')}" />`
}

/** The edit that puts `name` in the answer box holding `line`, or null outside one. */
function pdfInsertion(source, line, name) {
  const box = answerBoxAt(source, line)
  if (!box) return null
  const text = source.split('\n')[line]
  return { box: box.id, line, character: text.length, text: `\n\n${pdfReference(name)}\n` }
}

const OUTSIDE = 'Put the cursor inside the answer box the PDF belongs to — between its ::: lines — and run Attach PDF again. Nothing was attached.'
const VISUAL = 'Attach PDF needs to know which answer box the cursor is in, and visual mode does not tell extensions where the cursor is. Switch to source mode, put the cursor inside the answer box, and run Attach PDF again. Nothing was attached.'

async function attachPdf() {
  const editor = vscode.window.activeTextEditor
  const document = editor?.document
  if (!document || !document.fileName.toLowerCase().endsWith('.qmd')) {
    const tab = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input?.uri
    await vscode.window.showErrorMessage(tab && tab.fsPath.toLowerCase().endsWith('.qmd') ? VISUAL : 'Open your homework .qmd first, then run this.')
    return
  }
  const line = editor.selection.active.line
  if (!answerBoxAt(document.getText(), line)) { await vscode.window.showInformationMessage(OUTSIDE); return }
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { PDF: ['pdf'] }, openLabel: 'Attach PDF' })
  if (!picked || !picked.length) return
  const name = placeBesideDocument(document.fileName, picked[0].fsPath)
  const insertion = pdfInsertion(document.getText(), line, name)
  const applied = insertion && await editor.edit(edit => edit.insert(new vscode.Position(insertion.line, insertion.character), insertion.text))
  if (!applied) {
    fs.rmSync(path.join(path.dirname(document.fileName), name), { force: true })
    await vscode.window.showErrorMessage(`The PDF could not be added to the answer box, so ${name} was not kept beside the document. Nothing was attached.`)
    return
  }
  await vscode.window.showInformationMessage(`Attached ${name} to ${insertion.box.replace(/^ans-/, '')}. It is copied beside the document and travels with your hand-in.`)
}

module.exports = { attachPdf, pdfInsertion, pdfReference, OUTSIDE, VISUAL }
