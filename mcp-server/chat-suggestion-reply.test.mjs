import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('chat sends ordered choice sections to the addressed reader with the durable message', async t => {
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
  let sent
  const fetchCalls = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  __setFleetTransportForTest({
    ephemeral: async operation => {
      if (operation === 'resolve-chat-recipients') return { recipients: [reader] }
      if (operation === 'resolve-agent') return { agent: { id: reader, friendly_name: 'reader' } }
      if (operation === 'store-agents-by-ids') return []
      throw Error('Unexpected operation ' + operation)
    },
    durable: async (operation, payload) => {
      assert.equal(operation, 'chat')
      sent = payload
      assert.equal(payload.to, reader)
      return { ok: true, event_ids: [41] }
    },
  })
  await handleFleetTool('chat', { to: reader, message: '## Choose {.suggest}\n- **Continue**\n- **Pause** — pause the job *hold here*' })
  assert.equal(fetchCalls.mock.calls.some(call => String(call.arguments[0]).endsWith('/api/suggestions')), false)
  assert.equal(sent.from, author)
  assert.deepEqual(sent.choiceSections, [{ sectionIndex: 1, title: 'Choose', options: [
    { label: 'Continue', command: 'Continue' }, { label: 'Pause', text: 'pause the job', command: 'hold here' },
  ] }])
})
