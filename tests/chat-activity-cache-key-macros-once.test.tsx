// The activity-group render cache key sorts a preamble's macros once per
// macros object, not once per activity group per rebuild of the chat's items.
//
// In Skip's profile (build c37ce896d) flushActivity was the heaviest function
// in the tab, 13% of its JS, and the key's `Object.entries(macros).sort()` is
// what it spent it on: measured off the product, 3000 groups against a
// 200-macro preamble cost ~470 ms per rebuild that way and ~2.4 ms built once.
import assert from 'node:assert/strict'
import test from 'node:test'

test('activity cache keys build the macros part once per macros object', async () => {
  const { activityGroupCacheKey } = await import('../src/shapes/chat-render-cache-key')
  const { activityRenderCacheIdentity } = await import('../src/fleet/view-result.mjs')

  const macros: Record<string, string> = {}
  for (let i = 0; i < 200; i++) macros[`\\m${i}`] = `\\mathbb{R}^{${i}}`
  const otherMacros: Record<string, string> = { '\\E': '\\mathbb{E}' }
  const groups = Array.from({ length: 300 }, (_, i) => [
    { _dbId: i, from: 'fleet:a', timestamp: `t${i}`, _activity: true },
  ])

  const realEntries = Object.entries
  let macroEntryCalls = 0
  Object.entries = ((value: object) => {
    if (value === macros || value === otherMacros) macroEntryCalls++
    return realEntries(value)
  }) as typeof Object.entries
  let keys: string[]
  try {
    keys = groups.map(group => activityGroupCacheKey('content', 'proj', macros, group))
    for (const group of groups) activityGroupCacheKey('content', null, otherMacros, group)
  } finally {
    Object.entries = realEntries
  }
  console.log(`macro entry builds for ${groups.length * 2} keys over 2 macro objects: ${macroEntryCalls}`)
  assert.equal(macroEntryCalls, 2, `the macros part was built ${macroEntryCalls} times`)

  // Same string as before the change, so the cache's hits and misses are too.
  const expected = groups.map(group => [
    'content',
    'proj',
    Object.entries(macros).sort(),
    group.map(activityRenderCacheIdentity).join(','),
  ].join('::'))
  assert.deepEqual(keys, expected)

  // A new macros object (a preamble that loaded) is a new key.
  const reloaded = { ...macros, '\\new': 'x' }
  assert.notEqual(activityGroupCacheKey('content', 'proj', reloaded, groups[0]), keys[0])
})
