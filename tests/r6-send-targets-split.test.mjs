import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { chatTargetsInView } from '../src/fleet/chat-targets-in-view.mjs'
import { fleetFilterSendTargets } from '../shared/filter-semantics.mjs'

// Dynamic import + presence assertions (same pattern as r6-drop-previews):
// on ceddd1f the module exists but lacks the new export, so each test fails
// on its FIRST assertion instead of failing the file at link time.
const sem = await import('../shared/filter-semantics.mjs')

function needSem(name) {
  assert.equal(typeof sem[name], 'function', `filter-semantics exports ${name}`)
  return sem[name]
}

function extractTsx(file, name) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let result
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(ast)
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) result = `export const ${name} = ${node.initializer.getText(ast)}`
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(result, `extracts ${name}`)
  return ts.transpileModule(result, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
}

const FILTER = [[['to', 'dan-opus']], [['from', 'dan-opus']]]
const AGENTS = [
  { id: 'fleet:dan-opus', friendly_name: 'dan-opus', labels: [] },
  { id: 'fleet:dan', friendly_name: 'dan', labels: [] },
]

test('explicit send list wins; absent list keeps legacy derived routing', () => {
  const resolveChatSendTargets = needSem('resolveChatSendTargets')
  // Legacy shapes (absent, null, or present-but-undefined after a reset)
  // route exactly as before.
  for (const explicit of [undefined, null]) {
    assert.deepEqual(
      resolveChatSendTargets(explicit, FILTER, { agents: AGENTS }),
      fleetFilterSendTargets(FILTER, { agents: AGENTS }),
    )
  }
  assert.deepEqual(resolveChatSendTargets(undefined, FILTER, { agents: AGENTS }), ['dan-opus'])
  // An explicit list is used verbatim (a copy: callers cannot mutate the stored list).
  const explicit = ['dan-opus', 'dan']
  const resolved = resolveChatSendTargets(explicit, [], { agents: AGENTS })
  assert.deepEqual(resolved, ['dan-opus', 'dan'])
  assert.notEqual(resolved, explicit)
  // Explicit wins even when it disagrees with the filter (the split).
  assert.deepEqual(resolveChatSendTargets(['dan'], FILTER, { agents: AGENTS }), ['dan'])
  // Explicit empty stays empty (same as today's empty-filter composer).
  assert.deepEqual(resolveChatSendTargets([], FILTER, { agents: AGENTS }), [])
})

test('agent rename rewrites filter terms and explicit send targets together', () => {
  // Module-local (not exported): the declaration lands on the sandbox global.
  const sandbox = {}
  runInNewContext(extractTsx('../src/shapes/FleetChatShape.tsx', 'rewriteRenamedFilterAndTargets'), sandbox)
  const rewrite = sandbox.rewriteRenamedFilterAndTargets
  assert.equal(typeof rewrite, 'function')
  // Results come from the vm realm: normalize through JSON before deepEqual.
  const norm = value => JSON.parse(JSON.stringify(value))
  const prev = { 'fleet:dan': 'dan' }
  const curr = { 'fleet:dan': 'daniel' }
  // Filter-only legacy chat: filter rewritten, no list fabricated.
  assert.deepEqual(
    norm(rewrite([[['to', 'dan']]], undefined, prev, curr)),
    { filter: [[['to', 'daniel']]], changed: true },
  )
  // Explicit list rewritten alongside the filter.
  assert.deepEqual(
    norm(rewrite([[['to', 'dan-opus']]], ['dan-opus', 'dan'], prev, curr)),
    { filter: [[['to', 'dan-opus']]], sendTargets: ['dan-opus', 'daniel'], changed: true },
  )
  // Rename nobody references: identical inputs back, no write.
  const filter = [[['to', 'dan-opus']]]
  const out = rewrite(filter, ['dan-opus'], prev, curr)
  assert.equal(out.changed, false)
  assert.equal(out.filter, filter)
})

test('in-view targets follow the effective send list per shape', () => {
  const shape = (id, props, bounds, meta) => ({ id, type: 'fleet-chat', props, meta, __bounds: bounds })
  const editor = {
    getCurrentPageShapes: () => [
      shape('s1', { filter: FILTER }, { minX: 0, minY: 0, maxX: 10, maxY: 10 }),
      shape('s2', { filter: [] }, { minX: 0, minY: 0, maxX: 10, maxY: 10 }, { sendTargets: ['dan'] }),
      shape('s3', { filter: FILTER }, { minX: 100, minY: 100, maxX: 110, maxY: 110 }),
    ],
    getShapePageBounds: shape => shape.__bounds,
  }
  const viewport = { minX: 0, minY: 0, maxX: 50, maxY: 50 }
  // s1 derives dan-opus from its filter; s2 uses its explicit list; s3 is
  // out of view and contributes nothing.
  assert.deepEqual(
    chatTargetsInView(editor, viewport, AGENTS).sort(),
    ['fleet:dan', 'fleet:dan-opus'],
  )
})

test('fleetChatProps stays closed; the explicit list lives in arbitrary shape meta', async () => {
  const { fleetChatProps } = await import('../shared/shapes/fleet-panel-schema.mjs')
  assert.ok(!('sendTargets' in fleetChatProps), 'closed props declare no sendTargets')
  const { T } = await import('@tldraw/validate')
  const check = T.object(fleetChatProps)
  const base = { w: 1, h: 1, filter: [] }
  check.validate({ ...base })
  // Closed props still reject the key: the list must NOT travel in props.
  assert.throws(() => check.validate({ ...base, sendTargets: ['dan'] }), 'closed props reject the list')
  // Shape meta is arbitrary JSON, old and new alike: any explicit list
  // validates there, so no schema expansion is needed for the override.
  T.jsonValue.validate({ sendTargets: ['dan'] })
  T.jsonValue.validate({})
})
