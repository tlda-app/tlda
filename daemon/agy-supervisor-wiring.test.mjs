import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// The daemon's module-level `agents` array has been permanently empty since
// 8e2e15895 deleted the roster payload (Jul 2026); the JSONL path moved to
// the permission-ledger projection while the sqlite-tick supervisors were
// left reading the dead array. An agy supervisor fed `[]` emits no activity
// events: no cards, nothing searchable, never armed, roster stuck `unknown`.
const source = readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('fleet-daemon.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)

function findConstruction(name) {
  let found = null
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === name) found = node
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

test('agy supervisor reads ledger-projected agents, not the retired roster array', () => {
  const construction = findConstruction('createAgySupervisor')
  assert.ok(construction, 'fleet-daemon constructs the agy supervisor')
  const options = construction.arguments[0]
  assert.ok(options && ts.isObjectLiteralExpression(options), 'agy supervisor takes an options object')
  const getAgents = options.properties.find(
    (p) => ts.isPropertyAssignment(p) && p.name.getText(ast) === 'getAgents',
  )
  assert.ok(getAgents, 'agy supervisor wiring passes getAgents')
  const text = getAgents.initializer.getText(ast)
  assert.match(
    text,
    /currentJsonlBindingAgents/,
    `agy getAgents must use the ledger projection the JSONL ingestor uses (got: ${text})`,
  )
})
