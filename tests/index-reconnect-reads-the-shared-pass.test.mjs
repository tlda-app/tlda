/**
 * A reopened project event stream re-reads every project's sync state, since
 * events sent while it was down were missed; a deploy restart reopens every
 * open index tab at once. They share one pass per daemon: the index's real
 * effect, three tabs, reconnecting together against the server's real
 * per-daemon read.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { projectsSyncHealth } from '../server/lib/source-sync-state.mjs'

const source = (() => {
  const ast = ts.createSourceFile('App.tsx', readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let selected
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' && node.arguments[0]?.getText(ast).includes('/api/projects/health')) {
      assert.equal(selected, undefined, 'one effect reads /api/projects/health')
      selected = node.arguments[0].getText(ast)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(selected, 'the index effect that reads /api/projects/health')
  return ts.transpileModule(`exports.run = ${selected}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
})()

const bindings = { bregman: [{ daemonKey: 'mini' }], paper: [{ daemonKey: 'mini' }], notes: [{ daemonKey: 'imac' }] }

test('index tabs reconnecting together re-read everything in one pass per daemon', async () => {
  const passes = []
  const pending = []
  const health = () => projectsSyncHealth(Object.keys(bindings), {
    bindingsFor: project => bindings[project],
    connected: () => true,
    askDaemonAll: daemonKey => {
      passes.push(daemonKey)
      return new Promise(resolve => pending.push(() => resolve(daemonKey === 'mini'
        ? { bregman: { state: 'read', onWorkBranch: false, reason: 'off branch' }, paper: { state: 'read', onWorkBranch: true, unproposed: false } }
        : { notes: { state: 'read', onWorkBranch: true, unproposed: false } })))
    },
    reached: async () => true,
  })
  const finish = async () => {
    await new Promise(resolve => setImmediate(resolve))
    for (const done of pending.splice(0)) done()
    await new Promise(resolve => setImmediate(resolve))
  }
  const tabs = Array.from({ length: 3 }, () => {
    const tab = { asked: [], shown: null, listener: null }
    const out = {}
    runInNewContext(source, {
      exports: out, console, encodeURIComponent,
      ASSET_BASE: 'https://store.example.test',
      fetch: async url => {
        const path = url.replace('https://store.example.test', '')
        tab.asked.push(path)
        return { ok: true, json: async () => (path === '/api/projects/health' ? health() : { ok: true, sync: 'published' }) }
      },
      setDocHealth: value => { tab.shown = value },
      listenToProjectEvents: listener => { tab.listener = listener; return () => {} },
    })
    out.run()
    tab.listener.onOpen()
    return tab
  })
  await finish()
  assert.deepEqual(passes.sort(), ['imac', 'mini'], 'three tabs loading together: one pass per daemon')

  passes.length = 0
  for (const tab of tabs) { tab.asked.length = 0; tab.listener.onOpen() }
  await finish()
  for (const tab of tabs) {
    assert.deepEqual(tab.asked, ['/api/projects/health'], 'a reconnect re-reads every project')
    assert.equal(tab.shown.bregman.ok, false, 'and shows what is red now')
  }
  assert.deepEqual(passes.sort(), ['imac', 'mini'], 'three tabs reconnecting together: one pass per daemon')
})
