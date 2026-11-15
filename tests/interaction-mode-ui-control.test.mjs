import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INTERACTION_MODE_OPTIONS,
  agentSupportsInteractionMode,
  effectiveInteractionModeState,
  fetchAgentInteractionMode,
  postAgentInteractionMode,
  resolveInteractionModeTargetAgent,
} from '../src/fleet/interaction-mode-control.mjs'
import {
  chatAgentRowSignature,
  createChatAgentsSnapshotStore,
} from '../src/fleet/chat-agent-signature.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('INTERACTION_MODE_OPTIONS exposes Talk (𓀁), Look (𓁹), and Write (𓇋) in canonical order', () => {
  assert.deepEqual(
    INTERACTION_MODE_OPTIONS.map(o => ({ mode: o.mode, glyph: o.glyph, shortLabel: o.shortLabel })),
    [
      { mode: 'talk', glyph: '\u{13001}', shortLabel: 'Talk' },
      { mode: 'look', glyph: '\u{13079}', shortLabel: 'Look' },
      { mode: 'write', glyph: '\u{131CB}', shortLabel: 'Write' },
    ],
  )
})

test('resolveInteractionModeTargetAgent selects single enforced agent, ignores humans, and hides for human-only / multi-agent / goose / bot', () => {
  const skip = { id: 'fleet:skip', friendly_name: 'skip', human: true }
  const alice = { id: 'fleet:alice', friendly_name: 'alice', human: true }
  const claudeAgent = { id: 'fleet:c1', friendly_name: 'writer-claude', metadata: { kind: 'claude' } }
  const agyAgent = { id: 'fleet:a1', friendly_name: 'writer-agy', metadata: { kind: 'agy' } }
  const museAgent = { id: 'fleet:m1', friendly_name: 'writer-muse', metadata: { kind: 'muse' } }
  const codexAgent = { id: 'fleet:x1', friendly_name: 'writer-codex', metadata: { kind: 'codex' } }
  const gooseAgent = { id: 'fleet:g1', friendly_name: 'legacy-goose', metadata: { kind: 'goose' } }
  const botAgent = { id: 'fleet:todd', friendly_name: 'todd', metadata: { model: 'bot' } }
  const agents = [skip, alice, claudeAgent, agyAgent, museAgent, codexAgent, gooseAgent, botAgent]

  for (const agent of [claudeAgent, agyAgent, museAgent, codexAgent]) {
    assert.equal(agentSupportsInteractionMode(agent), true)
    assert.equal(
      resolveInteractionModeTargetAgent({ sendTargets: [agent.friendly_name], agents })?.id,
      agent.id,
    )
    // Human + 1 agent thread still resolves that single primary agent recipient
    assert.equal(
      resolveInteractionModeTargetAgent({ sendTargets: ['skip', agent.friendly_name], agents })?.id,
      agent.id,
    )
  }

  // Human-only threads -> null (never shown)
  assert.equal(resolveInteractionModeTargetAgent({ sendTargets: ['skip'], agents }), null)
  assert.equal(resolveInteractionModeTargetAgent({ sendTargets: ['skip', 'alice'], agents }), null)

  // Multi-agent threads -> null
  assert.equal(
    resolveInteractionModeTargetAgent({ sendTargets: ['writer-claude', 'writer-agy'], agents }),
    null,
  )

  // Unenforced retired goose & local bot -> null
  assert.equal(agentSupportsInteractionMode(gooseAgent), false)
  assert.equal(agentSupportsInteractionMode(botAgent), false)
  assert.equal(resolveInteractionModeTargetAgent({ sendTargets: ['legacy-goose'], agents }), null)
  assert.equal(resolveInteractionModeTargetAgent({ sendTargets: ['todd'], agents }), null)

  // Fallback from filter clauses when sendTargets is empty
  assert.equal(
    resolveInteractionModeTargetAgent({
      sendTargets: [],
      filter: [[['+', 'writer-agy'], ['+', 'skip']]],
      agents,
    })?.id,
    'fleet:a1',
  )
  assert.equal(
    resolveInteractionModeTargetAgent({
      sendTargets: [],
      filter: [[['+', 'skip']]],
      agents,
    }),
    null,
  )
})

test('effectiveInteractionModeState reconciles optimistic switches with authoritative server revisions', () => {
  // Default unrecorded state -> write (unrecorded)
  assert.deepEqual(
    effectiveInteractionModeState({ agent: { id: 'fleet:a1', metadata: {} } }),
    { mode: 'write', recorded: false, pending: false, revision: null, error: null },
  )

  // Optimistic switch takes immediate precedence while revision <= baseRevision
  const baseAgent = {
    id: 'fleet:a1',
    metadata: { interactionMode: { mode: 'write', revision: 2 } },
  }
  const optimistic = effectiveInteractionModeState({
    agent: baseAgent,
    optimisticState: { agentId: 'fleet:a1', mode: 'talk', baseRevision: 2, pending: true },
  })
  assert.equal(optimistic.mode, 'talk')
  assert.equal(optimistic.pending, true)

  // Newer server broadcast (revision 3 > baseRevision 2) supersedes optimistic state
  const updatedAgent = {
    id: 'fleet:a1',
    metadata: { interactionMode: { mode: 'look', revision: 3 } },
  }
  const reconciled = effectiveInteractionModeState({
    agent: updatedAgent,
    optimisticState: { agentId: 'fleet:a1', mode: 'talk', baseRevision: 2, pending: true },
  })
  assert.equal(reconciled.mode, 'look')
  assert.equal(reconciled.pending, false)
  assert.equal(reconciled.revision, 3)
})

test('fetchAgentInteractionMode and postAgentInteractionMode hit /api/fleet/agents/:id/interaction-mode', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        agent: 'fleet:a1',
        interactionMode: { mode: init?.method === 'POST' ? 'look' : 'talk', revision: init?.method === 'POST' ? 4 : 3 },
      }),
    }
  }

  const got = await fetchAgentInteractionMode('fleet:a1', { apiBase: 'http://example.test', fetchImpl: fakeFetch })
  assert.deepEqual(got, { mode: 'talk', revision: 3 })
  assert.equal(calls[0].url, 'http://example.test/api/fleet/agents/fleet%3Aa1/interaction-mode')

  const posted = await postAgentInteractionMode('fleet:a1', 'look', {
    setBy: 'fleet:skip',
    apiBase: 'http://example.test',
    fetchImpl: fakeFetch,
  })
  assert.deepEqual(posted, { mode: 'look', revision: 4 })
  assert.equal(calls[1].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[1].init.body), { mode: 'look', setBy: 'fleet:skip' })
})

test('chatAgentRowSignature invalidates when metadata.interactionMode changes so live chat glyphs and composer bar re-render', () => {
  const store = createChatAgentsSnapshotStore()
  const rowV1 = { id: 'fleet:a1', friendly_name: 'agy-1', metadata: { kind: 'agy', interactionMode: { mode: 'write', revision: 1 } } }
  const rowV2 = { id: 'fleet:a1', friendly_name: 'agy-1', metadata: { kind: 'agy', interactionMode: { mode: 'talk', revision: 2 } } }

  assert.notEqual(chatAgentRowSignature(rowV1), chatAgentRowSignature(rowV2))
  const snap1 = store.update([rowV1])
  const snap2 = store.update([rowV2])
  assert.equal(snap2.changed, true)
  assert.notEqual(snap1.snapshot, snap2.snapshot, 'snapshot store emits a new array reference when interactionMode changes')
})

test('FleetChatShape.tsx and fleet-chat.css wire the composer mode control for desktop and phone-mode', () => {
  const tsx = fs.readFileSync(path.join(REPO_ROOT, 'src', 'shapes', 'FleetChatShape.tsx'), 'utf8')
  const css = fs.readFileSync(path.join(REPO_ROOT, 'src', 'shapes', 'fleet-chat.css'), 'utf8')

  assert.match(tsx, /data-testid="fleet-composer-mode-bar"/)
  assert.match(tsx, /data-testid=\{`fleet-composer-mode-\$\{opt\.mode\}`\}/)
  assert.match(tsx, /resolveInteractionModeTargetAgent/)
  assert.match(tsx, /postAgentInteractionMode/)

  assert.match(css, /\.fleet-composer-mode-bar\b/)
  assert.match(css, /\.fleet-composer-mode-btn\.is-active\b/)
  assert.match(css, /body\.phone-mode\s+\.fleet-chat-shape\s+\.fleet-composer-mode-bar\b/)
})
