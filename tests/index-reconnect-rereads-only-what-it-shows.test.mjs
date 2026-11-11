/**
 * A reopened project event stream does not start a full sync pass: the index
 * read every project once at load, and `sync-changed` is the refresh. Events
 * missed while the stream was down could leave a red or unknown row stale, so
 * those rows, and only those, are asked again.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

function indexEffect() {
  const file = new URL('../src/App.tsx', import.meta.url)
  const ast = ts.createSourceFile('App.tsx', readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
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
  const asked = []
  let listener
  const out = {}
  runInNewContext(ts.transpileModule(`exports.run = ${selected}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports: out, console, Object, encodeURIComponent,
    ASSET_BASE: 'https://store.example.test',
    fetch: async url => {
      const path = url.replace('https://store.example.test', '')
      asked.push(path)
      return { ok: true, json: async () => (path === '/api/projects/health'
        ? { bregman: { ok: false, sync: 'not-on-work-branch', error: 'off branch' }, paper: { ok: true, sync: 'published' }, notes: { ok: true, sync: 'unknown', reason: 'mini restarting' } }
        : { ok: true, sync: 'published' }) }
    },
    setDocHealth() {},
    listenToProjectEvents: l => { listener = l; return () => {} },
  })
  out.run()
  return { asked, listener: () => listener }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('a reopened stream re-asks only the rows shown red or unknown, and starts no full pass', async () => {
  const { asked, listener } = indexEffect()
  listener().onOpen()
  await settle()
  assert.deepEqual(asked, ['/api/projects/health'], 'the full read happens once, at load')
  asked.length = 0
  listener().onOpen()
  await settle()
  assert.deepEqual(asked.sort(), ['/api/projects/bregman/sync/health', '/api/projects/notes/sync/health'])
  asked.length = 0
  listener().onEvent({ type: 'sync-changed', name: 'paper' })
  await settle()
  assert.deepEqual(asked, ['/api/projects/paper/sync/health'], 'sync-changed is the refresh')
})
