import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { CHAT_TEXT_PROPERTIES } from '../shared/fleet-messaging-schema.mjs'

const server = createServer((req, res) => {
  req.resume()
  req.on('end', () => res.end('{}'))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

const dir = mkdtempSync(join(tmpdir(), 'chat-amend-guidance-'))
process.env.FLEET_ID = 'fleet:sender'
process.env.TLDA_CONFIG_DIR = dir
process.env.TLDA_ENV = 'amend-guidance-test'
function writeDaemonConfig(extra = '') {
  writeFileSync(join(dir, 'daemon.yaml'), `environments:
  default: amend-guidance-test
  values:
    amend-guidance-test:
      database: ${origin}
      store: ${origin}
      licenseKey: ""
${extra}`)
}
writeDaemonConfig()
writeFileSync(join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
process.env.TLDA_TOKEN_AGENT = 'amend-guidance-token'

const { DEFAULT_REREAD_NOTICE_TEXT } = await import('../shared/config.mjs')
const {
  __setFleetTransportForTest,
  formatRereadNotice,
  getFleetTools,
  handleFleetTool,
} = await import('./fleet-tools.mjs')

after(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const textOf = result => result.content.map(c => c.text || '').join('\n')

test('formatRereadNotice preserves Skip verbatim test, drops "before the message is read", and restricts amend_id to broken compilation/syntax/links', () => {
  const notice = formatRereadNotice(DEFAULT_REREAD_NOTICE_TEXT, 10501665)
  assert.ok(notice.startsWith(`**Reread check:** ${DEFAULT_REREAD_NOTICE_TEXT}`), notice)
  assert.match(notice, /chat\(\{ amend_id: 10501665, message: "…" \}\)/)
  assert.match(notice, /ONLY to fix broken compilation, broken KaTeX\/markdown syntax, or broken links\/references — never rewrite substantive prose, numbers, schedules, or proposals in place/)
  assert.doesNotMatch(notice, /before the message is read|before read|before it is read/i)
  assert.doesNotMatch(notice, /If anything is vague or broken, fix it in place/)

  // Counterfactual: custom text with explicit {amend} placeholder expands inline without appending default trailer.
  const custom = formatRereadNotice('Broken render? Run {amend} now.', 42)
  assert.equal(custom, '**Reread check:** Broken render? Run `chat({ amend_id: 42, message: "…" })` now.')
})

test('chat() omits Reread check by default, prints it when surfaces: [chat] is configured, and scopes renderIssues amend_id guidance without "before read"', async () => {
  __setFleetTransportForTest({
    ephemeral: async (operation) => {
      if (operation === 'resolve-agent' || operation === 'store-agents-byids' || operation === 'store-agents-by-ids') {
        const recipient = { id: 'fleet:reader', friendly_name: 'reader', status: 'awake' }
        return operation === 'resolve-agent' ? { agent: recipient } : [recipient]
      }
      return null
    },
    durable: async (operation) => {
      if (operation === 'chat') return { ok: true, event_ids: [555] }
      if (operation === 'amend') return { ok: true, event_id: 555 }
      throw new Error(`unexpected durable ${operation}`)
    },
  })

  writeDaemonConfig()
  const quietSendText = textOf(await handleFleetTool('chat', { to: 'fleet:reader', message: 'Status check.' }))
  assert.match(quietSendText, /message id 555 — chat\(\{ amend_id: 555 \}\) only to fix broken compilation\/syntax\/links; never rewrite substance in place/)
  assert.doesNotMatch(quietSendText, /\*\*Reread check:\*\*/)
  assert.doesNotMatch(quietSendText, /before the message is read|before read|before it is read/i)

  const brokenSendText = textOf(await handleFleetTool('chat', { to: 'fleet:reader', message: 'Unclosed fence:\n```\nfoo' }))
  assert.match(brokenSendText, /Won't render properly/)
  assert.match(brokenSendText, /ONLY to fix broken compilation, broken KaTeX\/markdown syntax, or broken links\/references — never to rewrite substantive prose, numbers, schedules, or proposals in place/)
  assert.doesNotMatch(brokenSendText, /before the message is read|before read|before it is read/i)

  const brokenAmendText = textOf(await handleFleetTool('chat', { amend_id: 555, message: 'Still unclosed:\n```\nfoo' }))
  assert.match(brokenAmendText, /Still won't render/)
  assert.match(brokenAmendText, /ONLY to fix broken compilation, broken KaTeX\/markdown syntax, or broken links\/references — never to rewrite substantive prose, numbers, schedules, or proposals in place/)
  assert.doesNotMatch(brokenAmendText, /before the message is read|before read|before it is read/i)

  writeDaemonConfig('rereadNotice:\n  surfaces: [chat, edit]\n')
  const optedInSendText = textOf(await handleFleetTool('chat', { to: 'fleet:reader', message: 'Status check.' }))
  assert.match(optedInSendText, /\*\*Reread check:\*\*.*ONLY to fix broken compilation, broken KaTeX\/markdown syntax, or broken links\/references/s)
  assert.doesNotMatch(optedInSendText, /before the message is read|before read|before it is read/i)

  const amendText = textOf(await handleFleetTool('chat', { amend_id: 555, message: 'Status check.' }))
  assert.match(amendText, /Amended message 555 in place\./)
  assert.match(amendText, /never rewrite substantive prose, numbers, schedules, or proposals in place/)
  assert.doesNotMatch(amendText, /before the message is read|before read|before it is read/i)
})

test('chat tool schema and shared messaging schema forbid substantive rewrites via amend_id and omit before-read condition', () => {
  const chatTool = getFleetTools().find(t => t.name === 'chat')
  assert.ok(chatTool, 'chat tool schema must exist')
  for (const desc of [
    chatTool.description,
    chatTool.inputSchema.properties.amend_id.description,
    CHAT_TEXT_PROPERTIES.amend_id.description,
  ]) {
    assert.match(desc, /broken compilation/i)
    assert.match(desc, /KaTeX\/markdown syntax/i)
    assert.match(desc, /never rewrite substantive prose, numbers, schedules, or proposals in place/i)
    assert.doesNotMatch(desc, /before the message is read|before read|before it is read/i)
    assert.doesNotMatch(desc, /revise wording|re-render the update in place/i)
  }
})
