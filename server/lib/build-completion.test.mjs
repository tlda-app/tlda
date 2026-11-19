import test from 'node:test'
import assert from 'node:assert/strict'
import { completedBuildEvent, publishBuildCompletion } from './build-completion.mjs'

const sourceRevision = 'a'.repeat(40)
const hash = 'b'.repeat(40)
const artifact = { project: 'deck', branch: 'main', buildId: 'build-1', sourceRevision }
function completion(actor = 'fleet:writer') {
  return completedBuildEvent({ name: 'deck', hash, sourceRevision, acceptSeq: 12,
    revisionActor: { actor, actorUnknown: actor ? null : 'no-observed-edit' },
    pages: [{ file: 'decks/topic.html', source: { file: 'decks/topic.qmd' }, slides: [{}], build: artifact }],
  })
}

test('committed completion retains full identities and exact per-page artifact', () => {
  const event = completion()
  assert.equal(event.hash, hash)
  assert.equal(event.sourceRevision, sourceRevision)
  assert.equal(event.actor, 'fleet:writer')
  assert.deepEqual(event.decks[0].artifact, artifact)
  assert.throws(() => completedBuildEvent({ name: 'deck', hash: 'b'.repeat(7), sourceRevision }), /full/)
})

for (const readers of [[], ['fleet:monitor', 'fleet:writer']]) {
  test(`independent completion publishes with ${readers.length} card subscribers`, async () => {
    const records = [], pushes = [], incidents = []
    const store = {
      async findAgent(id) { return { id, human: false } },
      async insertEventRecord(event, options) { records.push({ event, options }); return { ...event, id: 23, timestamp: '2026-01-01T00:00:00Z' } },
      chat() { assert.fail('Completion must not send an addressed build card') },
    }
    await publishBuildCompletion(completion(), { store, push: event => pushes.push(event),
      noteUnattributed: () => true, tellAppLane: message => incidents.push(message) })
    assert.equal(records.length, 1)
    assert.deepEqual(records[0].event.to, [])
    assert.equal(pushes[0].metadata.actor, 'fleet:writer')
    assert.equal(pushes[0].metadata.actorIsAgent, true)
    assert.deepEqual(incidents, [])
  })
}

test('unknown writer still publishes and reports the known reason only to the bounded incident path', async () => {
  const sent = [], pushed = []
  let allowed = true
  const options = {
    store: { async insertEventRecord(event) { return { ...event, id: 4, timestamp: 'observed' } } },
    push: event => pushed.push(event), noteUnattributed: () => { const prior = allowed; allowed = false; return prior },
    tellAppLane: (text, metadata) => sent.push({ text, metadata }),
  }
  await publishBuildCompletion(completion(null), options)
  await publishBuildCompletion(completion(null), options)
  assert.equal(pushed.length, 2)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /no-observed-edit/)
  assert.equal(pushed[0].metadata.actorIsAgent, false)
})
