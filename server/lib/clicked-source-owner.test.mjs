import test from 'node:test'
import assert from 'node:assert/strict'
import { adoptClickedSourceDocument } from './clicked-source-owner.mjs'

const accepted = { tracked: true, path: 'outline.md', submission: { ok: true, revision: 'accepted' } }
function fixture({ answers = { first: false, owner: true }, disconnected = [], failAdopt = false, disconnectAfterLookup = false } = {}) {
  const calls = []
  const offline = new Set(disconnected)
  return { calls, run: () => adoptClickedSourceDocument({ project: 'paper', path: '/author/outline.md',
    bindings: Object.keys(answers).map(daemonKey => ({ daemonKey })),
    isConnected: key => !offline.has(key),
    send: async (key, params) => {
      calls.push([key, params.operation])
      if (params.operation === 'repo-path') {
        if (answers[key] instanceof Error) throw answers[key]
        if (disconnectAfterLookup && answers[key]) offline.add(key)
        return { inRepo: answers[key], tracked: false }
      }
      if (failAdopt) throw new Error('owner transport failed')
      return accepted
    },
  }) }
}

test('a negative first response does not hide the owner; only that owner adopts', async () => {
  const f = fixture()
  assert.deepEqual(await f.run(), { ...accepted, wasTracked: false })
  assert.deepEqual(f.calls, [['first', 'repo-path'], ['owner', 'repo-path'], ['owner', 'adopt-document']])
})
test('an early owner waits for a delayed candidate before adopting', async () => {
  let finishLookup
  const delayed = new Promise(resolve => { finishLookup = resolve })
  let adoptionCount = 0
  const result = adoptClickedSourceDocument({ project: 'paper', path: '/author/outline.md',
    bindings: [{ daemonKey: 'owner' }, { daemonKey: 'late' }], isConnected: () => true,
    send: async (key, params) => {
      if (params.operation === 'adopt-document') { adoptionCount++; return accepted }
      return key === 'owner' ? { inRepo: true } : delayed
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(adoptionCount, 0)
  finishLookup({ inRepo: true })
  await assert.rejects(result, /ambiguous/)
  assert.equal(adoptionCount, 0)
})
for (const [name, options, message] of [
  ['ambiguous ownership', { answers: { first: true, owner: true } }, /ambiguous/],
  ['disconnected candidate', { disconnected: ['owner'] }, /disconnected/],
  ['failed membership lookup', { answers: { first: false, owner: new Error('lookup failed') } }, /lookup failed/],
  ['unknown candidate alongside an owner', { answers: { first: new Error('lookup failed'), owner: true } }, /cannot verify ownership/],
  ['owner disconnects after lookup', { disconnectAfterLookup: true }, /disconnected after ownership/],
]) test(`${name} refuses before any adoption`, async () => {
  const f = fixture(options)
  await assert.rejects(f.run(), message)
  assert.ok(f.calls.every(([, op]) => op !== 'adopt-document'))
})
for (const [name, answers] of [['no bindings', {}], ['all checkouts answered no', { first: false, second: false }]]) {
  test(`${name} identifies an attachment without adopting a checkout file`, async () => {
    const f = fixture({ answers })
    assert.equal(await f.run(), null)
    assert.ok(f.calls.every(([, operation]) => operation === 'repo-path'))
  })
}
test('failed adoption stays with the owner and does not try another daemon', async () => {
  const f = fixture({ failAdopt: true })
  await assert.rejects(f.run(), /verified owner owner.*owner transport failed.*not substituted/)
  assert.deepEqual(f.calls.filter(([, op]) => op === 'adopt-document'), [['owner', 'adopt-document']])
})
test('refused submission is not reported as adoption', async () => {
  await assert.rejects(adoptClickedSourceDocument({ project: 'paper', path: '/author/outline.md',
    bindings: [{ daemonKey: 'owner' }], isConnected: () => true,
    send: async (_key, params) => params.operation === 'repo-path' ? { inRepo: true } :
      { ...accepted, submission: { ok: false, status: 'WrongHead' } },
  }), /WrongHead.*not substituted/)
})
test('the adoption waits longer than a slow settle; the ownership lookup does not', async () => {
  const waits = {}
  await adoptClickedSourceDocument({ project: 'paper', path: '/author/outline.md',
    bindings: [{ daemonKey: 'owner' }], isConnected: () => true,
    send: async (key, params, options) => {
      waits[params.operation] = options?.timeoutMs
      return params.operation === 'repo-path' ? { inRepo: true, tracked: false } : accepted
    },
  })
  // The settle behind a click took 102-107 s on testing; the old single
  // 120 s wait covered that with almost no margin and failed with the lookup.
  assert.ok(waits['adopt-document'] >= 5 * 107_000, `adoption wait ${waits['adopt-document']} ms`)
  assert.equal(waits['repo-path'], 120_000)
})
