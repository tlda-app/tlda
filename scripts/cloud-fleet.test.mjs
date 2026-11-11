import assert from 'node:assert/strict'
import test from 'node:test'
import { checkRuntime, createCloudFleetClient, validateServer } from './cloud-fleet.mjs'
import { IMAGE_DELIVERY_MAX_BYTES } from '../shared/image-attachments.mjs'

const recipient = 'fleet:cloud-test', thread = 'existing-cloud-test'
const token = 'test-only-credential-'.repeat(3)
const binding = { recipient_id: recipient, hosted_thread_id: thread }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
const client = fetchImpl => createCloudFleetClient({ server: 'https://main.example.ts.net', recipient, thread, token, fetchImpl })

test('client permits private tailnet/loopback origins and rejects public, credentials, paths and insecure remote URLs', () => {
  assert.equal(validateServer('https://main.example.ts.net/'), 'https://main.example.ts.net')
  assert.equal(validateServer('http://127.0.0.1:1234'), 'http://127.0.0.1:1234')
  for (const url of ['https://example.com', 'http://main.example.ts.net', 'https://user:secret@main.example.ts.net', 'https://main.example.ts.net/mcp', 'https://main.example.ts.net/?key=x']) assert.throws(() => validateServer(url))
})

test('configured proxy requires explicit native proxy support and TLS cannot be disabled', () => {
  assert.throws(() => checkRuntime({ HTTPS_PROXY: 'http://proxy.invalid' }, []), /--use-env-proxy/)
  assert.doesNotThrow(() => checkRuntime({ HTTPS_PROXY: 'http://proxy.invalid' }, ['--use-env-proxy']))
  assert.doesNotThrow(() => checkRuntime({ HTTPS_PROXY: 'http://proxy.invalid', NODE_USE_ENV_PROXY: '1' }, []))
  assert.throws(() => checkRuntime({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, []), /TLS/)
})

test('read-only check does not send credentials and distinguishes HTML fallback from MCP', async () => {
  const calls = []
  const result = await client(async (url, options) => {
    calls.push({ url, options })
    return url.endsWith('/api/health') ? json({ ok: true, store: 'up' }) : new Response('<html>app</html>', { headers: { 'content-type': 'text/html' } })
  }).check()
  assert.equal(result.reachable, true); assert.equal(result.hosted_endpoint.exposed, false)
  assert.equal(result.fleet_registration_verified, false); assert.equal(result.message_starts_next_turn_verified, false)
  assert.equal(calls.length, 2)
  for (const c of calls) { assert.equal(c.options.method, undefined); assert.equal(c.options.headers, undefined); assert.equal(c.options.redirect, 'error') }
})

test('binding mismatch blocks work requests before inbox/reply', async () => {
  let count = 0
  const c = client(async (_url, options) => { count++; const b = JSON.parse(options.body); return json({ jsonrpc: '2.0', id: b.id, result: { resultType: 'complete', structuredContent: { ...binding, hosted_thread_id: 'different-thread' } } }) })
  await assert.rejects(c.call('reply', { event_id: 1, message: 'work', request_id: 'one' }), /binding differs/)
  await assert.rejects(c.call('chat', { to: 'fleet:peer', message: 'work' }), /binding differs/)
  await assert.rejects(c.call('roster', {}), /binding differs/)
  assert.equal(count, 3)
})

test('worker client sends versioned protocol and verifies binding on each call', async () => {
  const requests = []
  const c = client(async (_url, options) => {
    const b = JSON.parse(options.body); requests.push(b)
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    assert.equal(options.headers['MCP-Name'], b.params.name)
    assert.equal(options.headers['X-Tlda-Hosted-Thread'], thread)
    assert.equal(b.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28')
    const data = b.params.name === 'hosted_binding' ? binding : { ...binding, messages: [], fetched_receipt: 'test-receipt' }
    return json({ jsonrpc: '2.0', id: b.id, result: { resultType: 'complete', structuredContent: data } })
  })
  await c.call('inbox'); await c.call('inbox')
  assert.deepEqual(requests.map(r => r.params.name), ['hosted_binding', 'inbox', 'hosted_binding', 'inbox'])
  await assert.rejects(c.call('events/subscribe'), /Unsupported/)
})

test('network denial and ambiguous HTTP failure do not trigger alternate routes or retries', async () => {
  let count = 0
  await assert.rejects(client(async () => { count++; throw new Error('proxy denied'); }).call('inbox'), /proxy denied/)
  assert.equal(count, 1)
  count = 0
  await assert.rejects(client(async () => { count++; return json({}, 503) }).call('inbox'), /HTTP 503/)
  assert.equal(count, 1)
})

test('mismatched response ID and HTML are not accepted as successful work', async () => {
  await assert.rejects(client(async () => json({ jsonrpc: '2.0', id: 'wrong', result: { resultType: 'complete', structuredContent: binding } })).call('inbox'), /matching successful result/)
  await assert.rejects(client(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })).call('inbox'), /Expected JSON/)
  await assert.rejects(client(async (_url, options) => json({ jsonrpc: '2.0', id: JSON.parse(options.body).id, result: { resultType: 'complete', structuredContent: { ok: false, error: 'not accepted' } } })).call('inbox'), /matching successful result/)
})

test('inbox preserves delivered image blocks and notices alongside the fetch receipt', async () => {
  // A valid image response can exceed the old 1 MiB JSON limit. Bytes are opaque
  // to this transport; image validation belongs to the hosted adapter.
  const content = [
    { type: 'image', mimeType: 'image/png', data: Buffer.alloc(1024 * 1024).toString('base64') },
    { type: 'text', text: 'View images withheld: document access is no longer authorized.' },
  ]
  const c = client(async (_url, options) => {
    const b = JSON.parse(options.body)
    return json({ jsonrpc: '2.0', id: b.id, result: { resultType: 'complete',
      structuredContent: b.params.name === 'hosted_binding' ? binding : { ...binding, messages: [], fetched_receipt: 'receipt' },
      ...(b.params.name === 'inbox' ? { content } : {}),
    } })
  })
  const result = await c.call('inbox')
  assert.equal(result.fetched_receipt, 'receipt')
  assert.deepEqual(result.content, content)
})

test('inbox response remains bounded even with image delivery enabled', async () => {
  const c = client(async (_url, options) => {
    const b = JSON.parse(options.body)
    return json({ jsonrpc: '2.0', id: b.id, result: { resultType: 'complete', structuredContent: binding,
      ...(b.params.name === 'inbox' ? { content: [{ type: 'image', mimeType: 'image/png', data: Buffer.alloc(IMAGE_DELIVERY_MAX_BYTES + 2 * 1024 * 1024).toString('base64') }] } : {}),
    } })
  })
  await assert.rejects(c.call('inbox'), /Hosted response exceeds/)
})
