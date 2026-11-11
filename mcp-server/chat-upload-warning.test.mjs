// The warning a send gets when the shared file's copy came back with no
// address. It says what the receipts show: no address for the copy (not that
// the bytes never arrived), and whether the server stored the message or it is
// still queued here. Trust review of 25a572f63, 2026-11-11.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

// An upload endpoint that accepts the bytes and answers without a url.
const upload = createServer((req, res) => { req.resume(); req.on('end', () => res.end('{}')) })
await new Promise(resolve => upload.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${upload.address().port}`

const dir = mkdtempSync(join(tmpdir(), 'chat-upload-warning-'))
process.env.FLEET_ID = 'fleet:sender'
process.env.TLDA_CONFIG_DIR = dir
process.env.TLDA_ENV = 'chat-upload-warning'
writeFileSync(join(dir, 'daemon.yaml'), `environments:
  default: chat-upload-warning
  values:
    chat-upload-warning:
      database: ${origin}
      store: ${origin}
      licenseKey: ""
`)
writeFileSync(join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
process.env.TLDA_TOKEN_AGENT = 'chat-upload-warning-control'
const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
after(() => { upload.close(); rmSync(dir, { recursive: true, force: true }) })

const file = join(dir, 'report.md')
writeFileSync(file, '# Report {#report}\n\nThe build is green.\n')
const textOf = result => result.content.map(c => c.text || '').join('\n')

function transportAnswering(chatReply) {
  const unexpected = []
  __setFleetTransportForTest({
    ephemeral: async (operation, payload) => {
      if (operation === 'resolve-agent' || operation === 'store-agents-by-ids') {
        const recipient = { id: 'fleet:reader', friendly_name: 'reader', status: 'awake' }
        return operation === 'resolve-agent' ? { agent: recipient } : [recipient]
      }
      unexpected.push(operation)
      return null
    },
    durable: async (operation) => {
      if (operation === 'chat') return chatReply
      if (operation === 'amend') return { ok: true }
      throw new Error(`unexpected durable ${operation}`)
    },
  })
  return unexpected
}

test('a stored send names no failed delivery, only the missing address and the amend', async () => {
  transportAnswering({ ok: true, event_ids: [4242] })
  const result = await handleFleetTool('chat', { to: 'fleet:reader', file, selector: 'report' })
  const text = textOf(result)
  assert.match(text, /No address came back for the file's copy/, text)
  assert.match(text, /without a url/)
  assert.match(text, /stored the message as id 4242/)
  assert.match(text, /chat\(\{ amend_id: 4242, file: /)
  assert.doesNotMatch(text, /did not reach the server|was delivered/)
})

test('a queued send says it is queued and offers no amend id', async () => {
  transportAnswering({ queued: true, operation_id: 'op-1' })
  const text = textOf(await handleFleetTool('chat', { to: 'fleet:reader', file, selector: 'report' }))
  assert.match(text, /No address came back for the file's copy/, text)
  assert.match(text, /queued here without a server id/)
  assert.doesNotMatch(text, /amend_id: \d|did not reach the server|was delivered/)
})

test('an amend says the same, with its own id', async () => {
  transportAnswering({ ok: true, event_ids: [1] })
  const text = textOf(await handleFleetTool('chat', { amend_id: 777, file, selector: 'report' }))
  assert.match(text, /No address came back for the file's copy/, text)
  assert.match(text, /amend_id: 777/)
  assert.doesNotMatch(text, /did not reach the server/)
})
