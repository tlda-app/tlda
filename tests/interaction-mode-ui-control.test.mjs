import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INTERACTION_MODE_OPTIONS,
  postAgentInteractionMode,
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

test('postAgentInteractionMode posts to /api/fleet/agents/:id/interaction-mode', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        agent: 'fleet:a1',
        interactionMode: { mode: 'look', revision: 4 },
      }),
    }
  }

  const posted = await postAgentInteractionMode('fleet:a1', 'look', {
    setBy: 'fleet:skip',
    apiBase: 'http://example.test',
    fetchImpl: fakeFetch,
  })
  assert.deepEqual(posted, { mode: 'look', revision: 4 })
  assert.equal(calls[0].url, 'http://example.test/api/fleet/agents/fleet%3Aa1/interaction-mode')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].init.body), { mode: 'look', setBy: 'fleet:skip' })
})

test('chatAgentRowSignature invalidates when metadata.interactionMode changes so the live chat glyphs re-render', () => {
  const store = createChatAgentsSnapshotStore()
  const rowV1 = { id: 'fleet:a1', friendly_name: 'agy-1', metadata: { kind: 'agy', interactionMode: { mode: 'write', revision: 1 } } }
  const rowV2 = { id: 'fleet:a1', friendly_name: 'agy-1', metadata: { kind: 'agy', interactionMode: { mode: 'talk', revision: 2 } } }

  assert.notEqual(chatAgentRowSignature(rowV1), chatAgentRowSignature(rowV2))
  const snap1 = store.update([rowV1])
  const snap2 = store.update([rowV2])
  assert.equal(snap2.changed, true)
  assert.notEqual(snap1.snapshot, snap2.snapshot, 'snapshot store emits a new array reference when interactionMode changes')
})

test('the mode control is the glyph on the agent name: no composer bar, a glyph picker that posts the mode', () => {
  const tsx = fs.readFileSync(path.join(REPO_ROOT, 'src', 'shapes', 'FleetChatShape.tsx'), 'utf8')
  const css = fs.readFileSync(path.join(REPO_ROOT, 'src', 'shapes', 'fleet-chat.css'), 'utf8')

  assert.doesNotMatch(tsx, /fleet-composer-mode/)
  assert.doesNotMatch(css, /fleet-composer-mode/)
  assert.match(tsx, /className="agent-mode-picker"/)
  assert.match(tsx, /chooseAgentMode\(modePicker\.agentId, opt\.mode\)/)
  assert.match(tsx, /postAgentInteractionMode\(agentId, mode/)
  assert.match(css, /\.agent-mode-picker \.agent-mode-glyph\b/)
})
