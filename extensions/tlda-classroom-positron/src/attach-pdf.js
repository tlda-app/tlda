'use strict'
const vscode = require('vscode')
const fs = require('fs')
const path = require('path')
const { placeBesideDocument } = require('./images')
const { answerBoxAt, answerBoxes } = require('./submission')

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

/** The same edit for a whole box: after its last line, or after its opening line if it is empty. */
function boxInsertion(source, box, name) {
  const line = box.close - 1 > box.open ? box.close - 1 : box.open
  return { box: box.id, line, character: source.split('\n')[line].length, text: `\n\n${pdfReference(name)}\n` }
}

/** Each answer box with the heading it sits under, for choosing one by name. */
function boxChoices(source) {
  const lines = source.split('\n')
  const headings = []
  let fence = null
  lines.forEach((line, n) => {
    const marker = line.match(/^\s*(```+|~~~+)/)?.[1]
    if (fence) { if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null; return }
    if (marker) { fence = marker; return }
    const heading = line.match(/^#{1,6}\s+(.*?)\s*(\{[^}]*\})?\s*$/)
    if (heading) headings[n] = heading[1].replace(/[*_`]/g, '')
  })
  return answerBoxes(source).map(box => {
    let n = box.open
    while (n >= 0 && headings[n] === undefined) n--
    return { label: box.id, description: n >= 0 ? headings[n] : '', box }
  })
}

const OUTSIDE = 'Put the cursor inside the answer box the PDF belongs to — between its ::: lines — and run Attach PDF again. Nothing was attached.'

async function attachPdf() {
  const editor = vscode.window.activeTextEditor
  let document = editor?.document
  let box
  if (document && document.fileName.toLowerCase().endsWith('.qmd')) {
    box = answerBoxAt(document.getText(), editor.selection.active.line)
    if (!box) { await vscode.window.showInformationMessage(OUTSIDE); return }
  } else {
    // Visual mode is Quarto's own editor, which does not say where its cursor
    // is. The student names the box instead.
    const tab = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input?.uri
    if (!tab || !tab.fsPath.toLowerCase().endsWith('.qmd')) { await vscode.window.showErrorMessage('Open your homework .qmd first, then run this.'); return }
    document = await vscode.workspace.openTextDocument(tab)
    const choices = boxChoices(document.getText())
    if (!choices.length) { await vscode.window.showErrorMessage('This document has no answer boxes, so there is nowhere to attach a PDF. Nothing was attached.'); return }
    const picked = await vscode.window.showQuickPick(choices, { title: 'Attach PDF', placeHolder: 'Which answer box is this PDF for?' })
    if (!picked) return
    box = picked.box
  }
  const chosen = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { PDF: ['pdf'] }, openLabel: 'Attach PDF' })
  if (!chosen || !chosen.length) return
  const name = placeBesideDocument(document.fileName, chosen[0].fsPath)
  const source = document.getText()
  const insertion = editor && document === editor.document
    ? pdfInsertion(source, editor.selection.active.line, name)
    : boxInsertion(source, answerBoxes(source).find(item => item.id === box.id) || box, name)
  const position = new vscode.Position(insertion.line, insertion.character)
  let applied
  if (editor && document === editor.document) {
    applied = await editor.edit(edit => edit.insert(position, insertion.text))
  } else {
    const edit = new vscode.WorkspaceEdit()
    edit.insert(document.uri, position, insertion.text)
    applied = await vscode.workspace.applyEdit(edit)
  }
  if (!applied) {
    fs.rmSync(path.join(path.dirname(document.fileName), name), { force: true })
    await vscode.window.showErrorMessage(`The PDF could not be added to the answer box, so ${name} was not kept beside the document. Nothing was attached.`)
    return
  }
  await vscode.window.showInformationMessage(`Attached ${name} to ${insertion.box.replace(/^ans-/, '')}. It is copied beside the document and travels with your hand-in.`)
}

module.exports = { attachPdf, boxChoices, boxInsertion, pdfInsertion, pdfReference, OUTSIDE }
