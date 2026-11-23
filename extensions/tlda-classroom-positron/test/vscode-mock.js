'use strict'
const Module = require('node:module')

// A stand-in for the `vscode` module, recording what the extension asks of it.
function mockVscode(overrides = {}) {
  const calls = { info: [], warning: [], error: [], commands: [], edits: [], dialogs: 0 }
  const vscode = {
    calls,
    Position: class { constructor(line, character) { this.line = line; this.character = character } },
    WorkspaceEdit: class { constructor() { this.inserts = [] } insert(uri, position, inserted) { this.inserts.push({ uri, position, inserted }) } },
    DocumentDropEdit: class { constructor(insertText) { this.insertText = insertText } },
    DocumentPasteEdit: class { constructor(insertText) { this.insertText = insertText } },
    DocumentDropOrPasteEditKind: { Text: 'text' },
    ProgressLocation: { Notification: 15 },
    Uri: { parse: value => ({ fsPath: decodeURIComponent(value.replace(/^file:\/\//, '')) }), file: fsPath => ({ fsPath }) },
    window: {
      activeTextEditor: undefined,
      tabGroups: { activeTabGroup: { activeTab: undefined } },
      async showInformationMessage(message) { calls.info.push(message) },
      async showWarningMessage(message, options) { calls.warning.push({ message, detail: options?.detail }) },
      async showErrorMessage(message) { calls.error.push(message) },
      async showOpenDialog() { calls.dialogs++; return undefined },
      async showQuickPick() { return undefined },
      registerUriHandler: () => ({ dispose() {} }),
    },
    workspace: { getConfiguration: () => ({ get: () => undefined }) },
    commands: { registerCommand: (name, run) => { calls.commands.push(name); return { dispose() {}, run } } },
    languages: { registerDocumentPasteEditProvider: () => ({ dispose() {} }), registerDocumentDropEditProvider: () => ({ dispose() {} }) },
    extensions: { getExtension: () => undefined },
    env: {},
  }
  for (const [key, value] of Object.entries(overrides)) Object.assign(vscode[key], value)
  return vscode
}

/** Load `modules` (paths under src/) fresh against `vscode`; returns them and a restore function. */
function withVscode(vscode, modules) {
  const original = Module._load
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return vscode
    return original.call(this, request, parent, isMain)
  }
  for (const key of Object.keys(require.cache)) if (key.includes(`${require('node:path').sep}src${require('node:path').sep}`)) delete require.cache[key]
  const loaded = modules.map(name => require(`../src/${name}`))
  return { loaded, restore() { Module._load = original } }
}

module.exports = { mockVscode, withVscode }
