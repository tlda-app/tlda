import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { detectAttachments, uploadAttachments } from '../shared/message-processing.mjs'
import { assertChatAttachmentPathAllowed, uploadFileToServer } from '../shared/chat-file-processing.mjs'

test('known store, environment and private-key names are refused without opening files', () => {
  for (const file of ['tokens.json', 'credentials.json', '.netrc', '.env', '.env.local', 'runtime.env',
    '.ssh/id_ed25519', '.aws/config', '.gnupg/private', '.azure/accessTokens.json',
    '.config/gcloud/application_default_credentials.json', 'id_rsa', '.ssh/service.key']) {
    assert.throws(() => assertChatAttachmentPathAllowed(path.join('/nonexistent-example', file)), /Protected credential or secret path/)
  }
  // Secrets are refused by location, not by file extension (Skip, Nov 24 2026:
  // "Extensions are not relevant. Locations are.").
  for (const file of ['report.txt', 'plot.png', 'docs/credential-handling.md', 'config/default.yaml',
    'docs/table_design.key', 'service.key', 'tls-key.pem', 'bundle.p12', 'cert.pfx']) {
    assert.doesNotThrow(() => assertChatAttachmentPathAllowed(path.join('/nonexistent-example', file)))
  }
})

function files(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-chat-private-path-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const token = path.join(root, '.config', 'tlda', 'tokens.json')
  fs.mkdirSync(path.dirname(token), { recursive: true })
  fs.writeFileSync(token, 'harmless regression control\n')
  const alias = path.join(root, 'report.json')
  fs.symlinkSync(token, alias)
  const report = path.join(root, 'report.txt')
  fs.writeFileSync(report, 'ordinary report\n')
  return { root, token, alias, report }
}

function observe(t, protectedPath) {
  const reads = [], uploads = []
  const read = fs.readFileSync
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (typeof file === 'string' && fs.realpathSync(file) === protectedPath) reads.push(file)
    return read.call(this, file, ...args)
  })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    uploads.push({ url, body: options.body.toString() })
    return { ok: true, json: async () => ({ url: '/uploads/ordinary' }) }
  })
  return { reads, uploads }
}

test('implicit token-store paths and aliases are refused before content read or upload', async t => {
  const { root, token, alias } = files(t)
  const { reads, uploads } = observe(t, token)
  for (const mention of [token, alias, `[store](${token})`, `/api/file?path=${encodeURIComponent(token)}`]) {
    const { inlineAttachments } = detectAttachments(`Read ${mention}`, root, 'https://fleet.example')
    assert.equal(inlineAttachments.length, 1)
    await uploadAttachments(inlineAttachments, 'https://fleet.example')
    assert.equal(inlineAttachments[0].broken, true)
    assert.match(inlineAttachments[0].error, /protected credential|secret path/i)
    assert.equal(inlineAttachments[0].url, undefined)
  }
  assert.deepEqual(reads, [], 'protected contents must never be opened')
  assert.deepEqual(uploads, [], 'no protected bytes reach the uploader')
})

test('the lower-level dependency uploader refuses a credential alias before reading', async t => {
  const { token, alias } = files(t)
  const { reads, uploads } = observe(t, token)
  await assert.rejects(uploadFileToServer(alias, 'https://fleet.example'), /protected credential|secret path/i)
  assert.deepEqual(reads, [])
  assert.deepEqual(uploads, [])
})

test('a harmless Markdown attachment cannot implicitly upload its credential dependency', async t => {
  const { root, token } = files(t)
  const markdown = path.join(root, 'report.md')
  fs.writeFileSync(markdown, `# Ordinary report\n[store](${token})\n`)
  const { reads, uploads } = observe(t, token)
  const { inlineAttachments } = detectAttachments(`Read ${markdown}`, root, 'https://fleet.example')
  await uploadAttachments(inlineAttachments, 'https://fleet.example')
  assert.deepEqual(reads, [])
  assert.equal(uploads.length, 1, 'only the harmless report is uploaded')
  assert.equal(uploads[0].body.includes('harmless regression control'), false)
  assert.deepEqual(inlineAttachments[0].depsMissing, [token])
})

test('ordinary attachments and quoted path text retain existing behavior', async t => {
  const { root, token, report } = files(t)
  const { reads, uploads } = observe(t, token)
  const detected = detectAttachments(`Read ${report}`, root, 'https://fleet.example')
  await uploadAttachments(detected.inlineAttachments, 'https://fleet.example')
  assert.equal(detected.inlineAttachments[0].broken, undefined)
  assert.equal(detected.inlineAttachments[0].url, 'https://fleet.example/uploads/ordinary')
  assert.equal(uploads[0].body, 'ordinary report\n')
  const quoted = detectAttachments('Read `' + token + '`', root, 'https://fleet.example')
  assert.deepEqual(quoted.inlineAttachments, [])
  assert.deepEqual(reads, [])
})
