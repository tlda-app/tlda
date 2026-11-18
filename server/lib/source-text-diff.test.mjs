import test from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { sourceTextDiff } from './source-text-diff.mjs'
import { sourceTextDiffRanges } from './source-text-diff-ranges.mjs'

function apply(text, after, changes) {
  for (const change of [...changes].reverse()) {
    text.delete(change.fromA, change.toA - change.fromA)
    text.insert(change.fromA, after.slice(change.fromB, change.toB))
  }
}

function reconstruct(before, after, changes) {
  let previousA = 0, previousB = 0, result = ''
  for (const c of changes) {
    assert.ok(c.fromA >= previousA && c.toA >= c.fromA && c.toA <= before.length)
    assert.ok(c.fromB >= previousB && c.toB >= c.fromB && c.toB <= after.length)
    assert.equal(before.slice(previousA, c.fromA), after.slice(previousB, c.fromB))
    result += before.slice(previousA, c.fromA) + after.slice(c.fromB, c.toB)
    previousA = c.toA; previousB = c.toB
  }
  assert.equal(result + before.slice(previousA), after)
}

for (const [before, after] of [
  ['', 'first\r\nsecond'], ['first\nsecond\n', ''],
  ['same\r\nno newline', 'same\r\nno newline'],
  ['old 🐈\r\nKeep μ and 🐈 here.\r\nold tail', 'new 🐕\r\nKeep μ and 🐈 here.\r\nnew tail'],
  ['one\n```\n\nrepeat\n```\ntwo\n```\n\nrepeat\n```\n', 'one changed\n```\n\nrepeat\n```\nadded\ntwo\n```\n\nrepeat\n```'],
]) test('character ranges reconstruct exact text across line boundaries', () => {
  reconstruct(before, after, sourceTextDiffRanges(before, after))
})

for (const multiline of [false, true]) test(`worker preserves offline edits in an unchanged ${multiline ? 'line' : 'part of a changed line'}`, async t => {
  const before = 'a'.repeat(800) + (multiline ? '\n' : '') + 'KEEP μ and 🐈 here.' + (multiline ? '\n' : '') + 'b'.repeat(800)
  const after = before.replace(/^a+/, 'x'.repeat(950)).replace(/b+$/, 'y'.repeat(700))
  const server = new Y.Doc(), offline = new Y.Doc()
  t.after(() => { server.destroy(); offline.destroy() })
  const text = server.getText('source')
  text.insert(0, before)
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(server))
  const local = offline.getText('source')
  local.delete(local.toString().indexOf('KEEP '), 5)
  local.insert(local.toString().indexOf('here.'), 'offline ')
  const changes = await sourceTextDiff(before, after)
  reconstruct(before, after, changes)
  server.transact(() => apply(text, after, changes))
  assert.equal(text.toString(), after)
  const vector = Y.encodeStateVector(server)
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(server))
  const expected = after.replace('KEEP ', '').replace('here.', 'offline here.')
  assert.equal(local.toString(), expected)
  Y.applyUpdate(server, Y.encodeStateAsUpdate(offline, vector))
  assert.equal(text.toString(), expected)
})

test('repeated document blocks and unequal line counts keep exact character ranges', async () => {
  const before = Array.from({ length: 300 }, (_, i) => `## Section ${i}\n\n\`\`\`{r}\nx <- ${i}\n\`\`\`\n\nKeep μ 🐈 ${i}.\n`).join('')
  const after = before.replace('Section 0', 'Opening section').replace('x <- 149', 'x <- 149 + 1\ny <- 2').replace('Section 299', 'Closing section')
  reconstruct(before, after, await sourceTextDiff(before, after))
})

test('many distinct lines do not split encoded surrogate pairs', () => {
  const before = Array.from({ length: 70_000 }, (_, i) => `line ${i}\n`).join('')
  const after = before.replace('line 65000\n', 'changed 65000\n').replace('line 69999\n', 'changed last')
  reconstruct(before, after, sourceTextDiffRanges(before, after))
})

test('a worker that exhausts its budget rejects without returning partial changes', async () => {
  await assert.rejects(sourceTextDiff('before', 'after', { timeoutMs: 1 }), /Source text diff exceeded 1 ms; live editor text is retained/)
})

test('large distant replacements complete within the budget and preserve every unchanged line', async () => {
  const before = Array.from({ length: 750 }, (_, i) => `${'a'.repeat(60)}\nKEEP ${i}\n${'b'.repeat(60)}\n`).join('')
  const after = before.replaceAll('a', 'x').replaceAll('b', 'y')
  const changes = await sourceTextDiff(before, after, { timeoutMs: 10_000 })
  reconstruct(before, after, changes)
  for (let i = 0; i < 750; i += 1) {
    const line = `KEEP ${i}\n`, start = before.indexOf(line)
    assert.ok(changes.every(c => c.toA <= start || c.fromA >= start + line.length), `unchanged line ${i} keeps its Yjs items`)
  }
})
