// A deploy keeps an unchanged broker running, so a new server's broker
// connection can complete as soon as evaluation yields. On 2026-11-11
// (c81e65ac4) a module-level await at unified-server.mjs:7183 held evaluation
// open, the broker's connect callback called releaseHeldNotifications before
// its `const` was initialized, and the server crash-looped until the deploy
// rolled back. A whole-server boot against a local broker did not reproduce it:
// whether the broker or the awaited work finishes first depends on the machine.
// So this reads the order itself: no module-level await may sit between the
// broker start and the definitions its connect callback calls.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ts = createRequire(import.meta.url)('typescript')
const file = join(dirname(fileURLToPath(import.meta.url)), 'unified-server.mjs')

function moduleLevelAwaits(sf) {
  const lines = []
  const visit = (node, inFunction) => {
    const fn = inFunction || ts.isFunctionLike(node)
    if (!fn && (node.kind === ts.SyntaxKind.AwaitExpression || (ts.isForOfStatement(node) && node.awaitModifier))) {
      lines.push(sf.getLineAndCharacterOfPosition(node.getStart()).line + 1)
    }
    ts.forEachChild(node, child => visit(child, fn))
  }
  visit(sf, false)
  return lines
}

test('no module-level await between the broker start and what its connect callback calls', () => {
  const source = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const lineOf = pattern => {
    const index = source.search(pattern)
    assert.ok(index >= 0, `unified-server.mjs no longer contains ${pattern}; update this test to the new names`)
    return source.slice(0, index).split('\n').length
  }
  const brokerStart = lineOf(/createFleetBroker\(serverRuntimeConfig\.broker/)
  const released = lineOf(/^const releaseHeldNotifications\b/m)
  const between = moduleLevelAwaits(sf).filter(line => line > brokerStart && line < released)
  assert.deepEqual(between, [],
    `module-level await at line(s) ${between.join(', ')} lets the broker connect (line ${brokerStart}) run before releaseHeldNotifications is defined (line ${released})`)
})
