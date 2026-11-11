/**
 * The project index asks whether a project's saves reached it only about
 * projects whose `sync-changed` event has fired since it loaded: each answer
 * costs a daemon round trip of git reads, and asking for every project on
 * every index load cost about 300 git processes on the Mini. The open
 * project's pill asks for its own. `/api/projects/health` reports rooms only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')

test('the projects health route reads rooms and never asks a daemon', () => {
  const source = read('server/routes/projects.mjs')
  const start = source.indexOf("router.get('/health'")
  const end = source.indexOf('router.', start + 1)
  assert.ok(start >= 0 && end > start, 'the health route is where this expects it')
  const route = source.slice(start, end)
  assert.match(route, /getOrCreateRoom/)
  assert.doesNotMatch(route, /SyncHealth|syncHealth|askDaemon/)
})

// Run the index's production effect with its React and transport boundaries
// substituted, then drive the event stream by hand.
function indexEffect() {
  const file = 'src/App.tsx'
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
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
  const state = { rooms: null, sync: {} }
  let listener
  const out = {}
  runInNewContext(ts.transpileModule(`exports.run = ${selected}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports: out, console, Set, encodeURIComponent,
    ASSET_BASE: 'https://store.example.test',
    fetch: async url => {
      asked.push(url.replace('https://store.example.test', ''))
      return { ok: true, json: async () => (url.endsWith('/api/projects/health') ? { paper: { ok: true, shapes: 1 } } : { ok: false, sync: 'unproposed', error: 'not sent' }) }
    },
    setDocHealth: value => { state.rooms = value },
    setSyncHealth: update => { state.sync = update(state.sync) },
    listenToProjectEvents: l => { listener = l; return () => {} },
  })
  out.run()
  return { asked, state, listener: () => listener }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('the index asks sync state only for a project whose sync-changed fired, and again for it on reopen', async () => {
  const { asked, state, listener } = indexEffect()
  listener().onOpen()
  await settle()
  assert.deepEqual(asked, ['/api/projects/health'], 'loading asks no project its sync state')

  asked.length = 0
  listener().onEvent({ type: 'sync-changed', name: 'paper' })
  listener().onEvent({ type: 'project-changed', name: 'other' })
  await settle()
  assert.deepEqual(asked, ['/api/projects/paper/sync/health'])
  assert.equal(state.sync.paper?.sync, 'unproposed', 'the answer is kept apart from room health')

  asked.length = 0
  listener().onOpen()
  await settle()
  assert.deepEqual(asked.sort(), ['/api/projects/health', '/api/projects/paper/sync/health'], 'a reopened stream re-asks the projects it had asked about, and only those')
})
