import test from 'node:test'
import assert from 'node:assert/strict'
import { diffTokens } from './word-diff.mjs'

const words = s => s.split(/\s+/).filter(Boolean)

test('a changed phrase is reported on both sides, everything else matches', () => {
  const a = words('For whatever reason, nobody who attends school in this city goes to college')
  const b = words('For reasons we will not get into, nobody from this city goes to college')
  const { deleted, added, matches } = diffTokens(a, b)
  assert.deepEqual(deleted.map(i => a[i]), ['whatever', 'reason,', 'who', 'attends', 'school', 'in'])
  assert.deepEqual(added.map(j => b[j]), ['reasons', 'we', 'will', 'not', 'get', 'into,', 'from'])
  for (const [i, j] of matches) assert.equal(a[i], b[j])
})

test('identical sequences match entirely', () => {
  const a = words('one two three')
  assert.deepEqual(diffTokens(a, [...a]), { matches: [[0, 0], [1, 1], [2, 2]], deleted: [], added: [] })
})

test('pure insertion and pure deletion', () => {
  assert.deepEqual(diffTokens([], ['x']).added, [0])
  assert.deepEqual(diffTokens(['x'], []).deleted, [0])
  const { added, deleted } = diffTokens(words('a b c'), words('a x b c'))
  assert.deepEqual([added, deleted], [[1], []])
})

test('matches are a valid, increasing alignment on a long page with one edit', () => {
  const a = Array.from({ length: 5000 }, (_, i) => `w${i % 97}`)
  const b = [...a.slice(0, 2500), 'NEW', ...a.slice(2501)]
  const { matches, added, deleted } = diffTokens(a, b)
  assert.deepEqual(added, [2500])
  assert.deepEqual(deleted, [2500])
  for (let k = 1; k < matches.length; k++) {
    assert.ok(matches[k][0] > matches[k - 1][0] && matches[k][1] > matches[k - 1][1])
  }
})
