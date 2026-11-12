import assert from 'node:assert/strict'
import test from 'node:test'
import { chatAgentSignature, createChatAgentsSnapshotStore, sameChatAgentSignatures } from '../src/fleet/chat-agent-signature'
import { agentDisplayLabel } from '../src/shapes/agent-display-label'
import { searchAutocompleteSuggestions } from '../src/fleet/search-autocomplete'
import { fleetParticipantResolver } from '../src/fleet/participant-resolver'

// Inbox, Search and the Preferences bot labels re-render only when
// chatAgentSignature changes. Whatever those consumers show from an agent must
// therefore change the signature when it changes.

const base = { id: 'fleet:a1', friendly_name: 'writer', pretty_name: 'Writer', human: false, labels: ['team'], runtime_status: { kind: 'ai', status: 'awake' } }
const shown = (agent: any) => ({
  label: agentDisplayLabel(agent),
  // A name typed after an agent key offers the agent's friendly names.
  suggestions: JSON.stringify(searchAutocompleteSuggestions('from:wr', 7, { agents: [agent] } as any)),
  // Thread partners resolve by friendly name or by a unique label.
  byName: fleetParticipantResolver([agent], 'fleet:me', 'me')('writer'),
  byLabel: fleetParticipantResolver([agent], 'fleet:me', 'me')('docs'),
  // Status labels resolve too: a unique awake agent answers to 'awake'.
  byStatus: fleetParticipantResolver([agent], 'fleet:me', 'me')('awake'),
  human: !!agent.human,
})

for (const [field, value] of [
  ['pretty_name', 'Lead writer'],
  ['friendly_name', 'writer-2'],
  ['labels', ['team', 'docs']],
  ['human', true],
  ['runtime_status', { kind: 'ai', status: 'hibernating' }],
] as const) {
  test(`a change to ${field} that changes what is shown changes the signature`, () => {
    const changed = { ...base, [field]: value }
    assert.notDeepEqual(shown(changed), shown(base), `${field} changes what the consumers show`)
    assert.notEqual(chatAgentSignature([changed]), chatAgentSignature([base]), `so it must change the signature`)
  })
}

test('the shown name prefers the pretty name', () => {
  assert.equal(agentDisplayLabel(base), 'Writer')
  assert.equal(agentDisplayLabel({ ...base, pretty_name: undefined }), 'writer')
})

test('unchanged fleet rows are serialized once across roster updates and subscribers', () => {
  let reads = 0
  const agent = { ...base, get labels() { reads++; return ['team'] } }
  const first = chatAgentSignature([agent])
  assert.equal(reads, 1)
  assert.equal(chatAgentSignature([agent]), first)
  assert.equal(reads, 1, 'a new roster array does not serialize the same row again')
  assert.notEqual(chatAgentSignature([{ ...agent, labels: ['changed'] }]), first)
})

test('createChatAgentsSnapshotStore preserves snapshot identity across non-chat deltas without serializing untouched rows', () => {
  const store = createChatAgentsSnapshotStore()
  let untouchedReads = 0
  const untouched = {
    ...base,
    id: 'fleet:untouched',
    get labels() {
      untouchedReads++
      return ['team']
    },
  }
  const activeV1 = { ...base, id: 'fleet:active', last_active: '2026-11-12T08:00:00Z' }
  const first = store.update([untouched, activeV1])
  assert.equal(first.changed, true)
  assert.equal(untouchedReads, 0, 'initial store load does not need to serialize rows until a row reference changes')

  // Heartbeat replaces activeV1 with activeV2 (only last_active changed).
  const activeV2 = { ...activeV1, last_active: '2026-11-12T08:00:05Z' }
  const second = store.update([untouched, activeV2])
  assert.equal(second.changed, false, 'non-chat field change does not publish a new snapshot')
  assert.equal(second.snapshot, first.snapshot, 'subscribers keep the exact same array reference')
  assert.equal(untouchedReads, 0, 'pointer-equal untouched row is never serialized')

  // A subsequent tick with activeV2 still in place is now pointer-equal in lastChecked.
  const third = store.update([untouched, activeV2])
  assert.equal(third.changed, false)
  assert.equal(third.snapshot, first.snapshot)
  assert.equal(untouchedReads, 0)

  // Changing a chat-visible field publishes a new snapshot.
  const activeV3 = { ...activeV2, pretty_name: 'Active Renamed' }
  const fourth = store.update([untouched, activeV3])
  assert.equal(fourth.changed, true)
  assert.notEqual(fourth.snapshot, first.snapshot)
  assert.equal(fourth.snapshot[1], activeV3)
  assert.equal(sameChatAgentSignatures(first.snapshot, fourth.snapshot), false)
})
