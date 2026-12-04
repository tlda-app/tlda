import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// The daemon's module-level `agents` array has been permanently empty since
// f2c1e7029 deleted the roster payload (Jul 2026); the JSONL path moved to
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

for (const [label, factory] of [['agy', 'createAgySupervisor'], ['goose', 'createGooseSupervisor'], ['promptPlan', 'createPromptPlan']]) test(`${label} supervisor reads ledger-projected agents, not the retired roster array`, () => {
  const construction = findConstruction(factory)
  assert.ok(construction, `fleet-daemon constructs the ${label} supervisor`)
  const options = construction.arguments[0]
  assert.ok(options && ts.isObjectLiteralExpression(options), 'supervisor takes an options object')
  const getAgents = options.properties.find(
    (p) => ts.isPropertyAssignment(p) && p.name.getText(ast) === 'getAgents',
  )
  assert.ok(getAgents, `${label} supervisor wiring passes getAgents`)
  const text = getAgents.initializer.getText(ast)
  assert.match(
    text,
    /currentJsonlBindingAgents/,
    `${label} getAgents must use the ledger projection the JSONL ingestor uses (got: ${text})`,
  )
})

// An AGY shell write leaves no Edit/Write record; the settle credits it only
// through the ingester's command record, as it does Claude's Bash.
test('agy supervisor feeds AGY Bash commands to the ingester', () => {
  const options = findConstruction('createAgySupervisor').arguments[0]
  const recordCommand = options.properties.find(
    (p) => ts.isPropertyAssignment(p) && p.name.getText(ast) === 'recordCommand',
  )
  assert.ok(recordCommand, 'agy supervisor wiring passes recordCommand')
  assert.match(recordCommand.initializer.getText(ast), /jsonlIngestor\.recordCommand\(/)
})
