import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const configDir = mkdtempSync(join(tmpdir(), 'chat-plan-output-'))
process.env.FLEET_ID = 'fleet:plan-reader'
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'plan-output'
writeFileSync(join(configDir, 'daemon.yaml'), `environments:
  default: plan-output
  values:
    plan-output:
      database: http://127.0.0.1:1
      store: http://127.0.0.1:1
      licenseKey: ""
`)
after(() => rmSync(configDir, { recursive: true, force: true }))
const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

test('native plan formatter accepts the narrow read projection and preserves exact marked words', async () => {
  const link = '[the table](/docs/moments/slides.html#count-table)'
  // The archive's store optimization omits text and unrelated metadata. Pin
  // that consumer contract without changing the independently owned query.
  const events = [{ id: 12, timestamp: '2026-10-12T12:00:00Z', metadata: {
    context: { doc: 'moments' },
    chat_marks: [
      { status: 'live', quote: 'Keep **these words** and $x^2$.', slide: { deck: 'moments', id: 'later' } },
      { status: 'cut', human: true, quote: link, slide: { deck: 'moments', id: 'count-table' } },
      { status: 'question', quote: 'Which population?' },
      { status: 'yank', quote: 'Copied, not a plan' },
      { status: 'live', quote: 'Other deck', slide: { deck: 'other', id: 'first' } },
    ],
  } }]
  const before = structuredClone(events)
  __setFleetTransportForTest({
    ephemeral: async (operation, args) => {
      assert.equal(operation, 'chat-plan')
      assert.deepEqual(args, { since: '2026-10-12T00:00:00Z' })
      return { ok: true, events }
    },
    durable: async () => { throw new Error('reading the plan must not write') },
  })
  const result = await handleFleetTool('chat_plan', { deck: 'moments', since: '2026-10-12T00:00:00Z' }, {
    slideOrder: ['count-table', 'later'],
  })
  assert.equal(result.isError, undefined)
  assert.equal(result.content[0].text, 'Plan for moments, from his marked messages (live green, cut black, question orange; ✎ = his mark):\n\n'
    + `slide #count-table\n  cut✎  chat#12  "${link}"\n`
    + 'slide #later\n  live  chat#12  "Keep **these words** and $x^2$."\n'
    + 'unplaced\n  question  chat#12  "Which population?"')
  assert.deepEqual(events, before)
})
