import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('a chat suggestion sends the selected command or label back to its author', async t => {
  const author = 'fleet:author'
  const reader = 'fleet:reader'
  const dir = await mkdtemp(join(tmpdir(), 'chat-suggestion-reply-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.FLEET_ID = author
  process.env.TLDA_CONFIG_DIR = dir
  process.env.TLDA_ENV = 'preview'
  await writeFile(join(dir, 'daemon.yaml'), JSON.stringify({ environments: {
    default: 'preview', values: { preview: { database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '' } },
  } }))
  const { handleFleetTool, __setFleetTransportForTest } = await import('./fleet-tools.mjs')
  let posted
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname === '/api/suggestions' && options.method === 'POST') posted = JSON.parse(options.body)
    return Response.json({})
  })
  __setFleetTransportForTest({
    ephemeral: async operation => {
      if (operation === 'resolve-chat-recipients') return { recipients: [reader] }
      if (operation === 'resolve-agent') return { agent: { id: reader, friendly_name: 'reader' } }
      if (operation === 'store-agents-by-ids') return []
      throw Error('Unexpected operation ' + operation)
    },
    durable: async (operation, payload) => {
      assert.equal(operation, 'chat')
      assert.equal(payload.to, reader)
      return { ok: true, event_ids: [41] }
    },
  })
  await handleFleetTool('chat', { to: reader, message: '## Choose {.suggest}\n- **Continue**\n- **Pause** — pause the job *hold here*' })
  assert.equal(posted.agentId, author)
  assert.deepEqual(posted.suggestions.map(chip => [chip.messageId, chip.command, chip.targetId ?? posted.agentId]), [
    [41, 'Continue', author], [41, 'hold here', author],
  ])
})
