import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { ensureModesForLiveAgents, writeModeFile } from '../agent-launch/agent-mode-file.mjs'
import { isEnforcedHarness, modeFilePath, readMode } from '../shared/agent-mode.mjs'

// Exercise the actual welcome block without starting a second daemon or
// writing into the machine's mode directory.
const source = fs.readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('fleet-daemon.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
let welcomeBlock = null
function visit(node) {
  if (ts.isTryStatement(node) && node.tryBlock.getText(ast).includes('ensureModesForLiveAgents(bindings')) {
    assert.equal(welcomeBlock, null, 'one welcome mode repair block')
    welcomeBlock = node.getText(ast)
  }
  ts.forEachChild(node, visit)
}
visit(ast)
assert.ok(welcomeBlock)
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

function setup(t, probe, shutdownStarted = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'welcome-mode-files-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const env = { HOME: home, TLDA_CONFIG_DIR: home }
  const rows = ['claude', 'codex', 'muse', 'agy', 'goose'].map(kind => ({
    id: `fleet:${kind}`, daemonKey: 'machine:testing', sessionKind: kind, tmuxSession: `live-${kind}`,
  }))
  rows.push({ id: 'fleet:other', daemonKey: 'other:testing', sessionKind: 'codex', tmuxSession: 'live-other' })
  rows.push({ id: 'fleet:quiet', daemonKey: 'machine:testing', sessionKind: 'codex', tmuxSession: 'absent' })
  const info = [], warnings = []
  let bindingReads = 0
  const dependencies = {
    shutdownStarted,
    listRuntimeSessionNames: async () => probe,
    TMUX_SOCKET: null,
    permissionLedger: {
      listProcessBindingSummaries() { bindingReads++; return rows },
      listProcessBindings() { assert.fail('mode repair does not need permission grants') },
    },
    MACHINE_ID: 'machine', ACTIVE_ENV: 'testing', isEnforcedHarness,
    withLocalAgentIdResolver: fn => fn(id => `local-${id.slice(6)}`),
    ensureModesForLiveAgents: (bindings, options) => ensureModesForLiveAgents(bindings, { ...options, env }),
    log: { info: message => info.push(message), warn: message => warnings.push(message) },
  }
  const run = () => new AsyncFunction(...Object.keys(dependencies), welcomeBlock)(...Object.values(dependencies))
  return { env, rows, info, warnings, run, bindingReads: () => bindingReads }
}

test('welcome uses verified runtime names and preserves existing modes for both identities', async t => {
  const h = setup(t, { probed: true, names: ['live-claude', 'live-codex', 'live-muse', 'live-agy', 'live-goose', 'live-other'], uncertain: [] })
  writeModeFile({ id: 'local-claude', mode: 'talk', env: h.env })
  writeModeFile({ id: 'fleet:codex', mode: 'look', env: h.env })
  const before = ['local-claude', 'fleet:codex'].map(id => fs.readFileSync(modeFilePath(id, h.env), 'utf8'))
  await h.run()
  assert.deepEqual(h.warnings, [])
  assert.equal(h.bindingReads(), 1)
  for (const [kind, mode] of [['claude', 'talk'], ['codex', 'look'], ['muse', 'write'], ['agy', 'write']]) {
    for (const id of [`fleet:${kind}`, `local-${kind}`]) assert.equal(readMode(id, { env: h.env }).mode, mode)
  }
  assert.deepEqual(['local-claude', 'fleet:codex'].map(id => fs.readFileSync(modeFilePath(id, h.env), 'utf8')), before)
  for (const kind of ['goose', 'other', 'quiet']) {
    for (const id of [`fleet:${kind}`, `local-${kind}`]) assert.equal(fs.existsSync(modeFilePath(id, h.env)), false)
  }
  assert.match(h.info[0], /4 live enforced agents.*4 mode files written/)
})

test('an incomplete runtime probe preserves files and reports its actual uncertainty', async t => {
  const h = setup(t, { probed: false, names: ['live-codex'], uncertain: ['ps: process snapshot unavailable'] })
  writeModeFile({ id: 'local-codex', mode: 'talk', env: h.env })
  const file = modeFilePath('local-codex', h.env), before = fs.readFileSync(file, 'utf8')
  await h.run()
  assert.equal(h.bindingReads(), 0)
  assert.deepEqual(h.info, [])
  assert.match(h.warnings[0], /live runtime probe failed: ps: process snapshot unavailable/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(fs.existsSync(modeFilePath('fleet:codex', h.env)), false)
})

test('a successful empty runtime probe performs no mode writes', async t => {
  const h = setup(t, { probed: true, names: [], uncertain: [] })
  await h.run()
  assert.deepEqual(h.warnings, [])
  assert.match(h.info[0], /0 live enforced agents.*0 mode files written/)
  for (const row of h.rows) assert.equal(fs.existsSync(modeFilePath(row.id, h.env)), false)
})

test('a welcome runtime probe returning after shutdown cannot restore mode files', async t => {
  const h = setup(t, { probed: true, names: ['live-codex'], uncertain: [] }, true)
  await h.run()
  assert.equal(h.bindingReads(), 0)
  assert.deepEqual(h.info, [])
  assert.deepEqual(h.warnings, [])
  assert.equal(fs.existsSync(modeFilePath('fleet:codex', h.env)), false)
})
