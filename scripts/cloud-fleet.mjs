#!/usr/bin/env node
// A finite-turn client for the existing hosted adapter. No daemon, registration,
// subscription, background polling, or platform resume API is implemented here.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { IMAGE_DELIVERY_MAX_BYTES } from '../shared/image-attachments.mjs'

const VERSION = '2026-07-28'
const META = 'io.modelcontextprotocol/'
// reply remains callable only for the bounded migration of existing automation.
const TOOLS = new Set(['hosted_binding', 'inbox', 'ack_inbox', 'chat', 'roster', 'reply'])
// Match the hosted bridge's image budget, including base64 and text overhead.
const MAX_INBOX_RESPONSE_BYTES = Math.ceil(IMAGE_DELIVERY_MAX_BYTES * 4 / 3) + 2 * 1024 * 1024

export function validateServer(value) {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (!local && (url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net'))) || (local && !['http:', 'https:'].includes(url.protocol))) throw new Error('Server must be an explicit HTTPS tailnet origin or a loopback test origin, without credentials, path or query')
  return url.origin
}

export function checkRuntime(environment = process.env, execArgs = process.execArgv) {
  if (environment.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('Cloud fleet client requires TLS certificate verification')
  const proxySet = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].some(key => environment[key])
  const options = (environment.NODE_OPTIONS || '').split(/\s+/)
  if (proxySet && environment.NODE_USE_ENV_PROXY !== '1' && ![...execArgs, ...options].includes('--use-env-proxy')) throw new Error('Configured proxy requires Node --use-env-proxy; no direct retry will be attempted')
}

async function boundedJSON(response, maxBytes = 1024 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) throw new Error(`Expected JSON from the hosted adapter; received HTTP ${response.status} with a different content type`)
  const chunks = []; let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > maxBytes) throw new Error(`Hosted response exceeds ${maxBytes} bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createCloudFleetClient({ server, recipient, thread, token, fetchImpl = fetch }) {
  const origin = validateServer(server)
  const request = (path, options = {}) => fetchImpl(origin + path, { redirect: 'error', signal: AbortSignal.timeout(15000), ...options })
  async function check() {
    const healthResponse = await request('/api/health')
    if (!healthResponse.ok) throw new Error(`Main health returned HTTP ${healthResponse.status}`)
    const health = await boundedJSON(healthResponse)
    const adapter = await request('/mcp/hosted')
    // The implemented POST-only router returns 405, including before auth.
    // An SPA fallback can return 200 HTML; that is not an active MCP adapter.
    const contentType = adapter.headers.get('content-type')
    const exposed = adapter.status === 405 && adapter.headers.get('allow') === 'POST'
    await adapter.body?.cancel()
    return { server: origin, reachable: health.ok === true && health.store === 'up', health, hosted_endpoint: { status: adapter.status, content_type: contentType, exposed, note: exposed ? 'POST-only route observed; binding and tools are not verified' : 'Expected POST-only hosted route was not observed' }, fleet_registration_verified: false, message_starts_next_turn_verified: false }
  }
  async function rpc(name, args) {
    if (typeof token !== 'string' || token.length < 32 || /[\r\n]/.test(token)) throw new Error('An existing scoped adapter credential must be injected as TLDA_HOSTED_TOKEN')
    const id = randomUUID()
    const body = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { [META + 'protocolVersion']: VERSION, [META + 'clientInfo']: { name: 'tlda-cloud-fleet', version: '1.0.0' }, [META + 'clientCapabilities']: {} } } }
    const response = await request('/mcp/hosted', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': VERSION, 'MCP-Method': 'tools/call', 'MCP-Name': name, ...(thread ? { 'X-Tlda-Hosted-Thread': thread } : {}) }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`Hosted ${name} returned HTTP ${response.status}; no automatic retry was made`)
    const value = await boundedJSON(response, name === 'inbox' ? MAX_INBOX_RESPONSE_BYTES : undefined)
    if (value.jsonrpc !== '2.0' || value.id !== id || value.error || value.result?.isError || value.result?.resultType !== 'complete' || !value.result?.structuredContent || value.result.structuredContent.ok === false) throw new Error(`Hosted ${name} did not return a matching successful result`)
    return { ...value.result.structuredContent, ...(Array.isArray(value.result.content) ? { content: value.result.content } : {}) }
  }
  async function binding() {
    if (typeof recipient !== 'string' || !/^fleet:[\w-]+$/.test(recipient) || typeof thread !== 'string' || !thread.trim()) throw new Error('Verified TLDA_HOSTED_RECIPIENT and TLDA_HOSTED_THREAD_ID are required')
    const value = await rpc('hosted_binding', {})
    if (value.recipient_id !== recipient || value.hosted_thread_id !== thread) throw new Error('Hosted binding differs from the approved recipient/thread; no work request was sent')
    return value
  }
  async function call(name, args = {}) {
    if (!TOOLS.has(name)) throw new Error('Unsupported cloud fleet action')
    const verified = await binding()
    if (name === 'hosted_binding') return verified
    const result = await rpc(name, args)
    if (name === 'inbox' && (result.recipient_id !== recipient || result.hosted_thread_id !== thread)) throw new Error('Inbox binding changed during the request')
    return result
  }
  return { check, call }
}

export async function main(argv, environment = process.env) {
  const [action, flag, server, ...extra] = argv
  if (!['check', 'binding', 'inbox', 'ack', 'chat', 'roster', 'reply'].includes(action) || flag !== '--server' || !server || extra.length) throw new Error('Usage: node --use-env-proxy scripts/cloud-fleet.mjs check|binding|inbox|ack|chat|roster --server HTTPS_TAILNET_ORIGIN; ack/chat/roster read JSON arguments from stdin (legacy reply remains supported)')
  checkRuntime(environment)
  const client = createCloudFleetClient({ server, recipient: environment.TLDA_HOSTED_RECIPIENT, thread: environment.TLDA_HOSTED_THREAD_ID, token: environment.TLDA_HOSTED_TOKEN })
  if (action === 'check') return client.check()
  let args = {}
  if (['ack', 'chat', 'roster', 'reply'].includes(action)) {
    const bytes = readFileSync(0)
    if (bytes.length > 262144) throw new Error('Arguments exceed 256 KiB')
    args = JSON.parse(bytes.toString('utf8'))
  }
  return client.call({ binding: 'hosted_binding', inbox: 'inbox', ack: 'ack_inbox', chat: 'chat', roster: 'roster', reply: 'reply' }[action], args)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(value => {
    console.log(JSON.stringify(value, null, 2))
    if ('reachable' in value && (!value.reachable || !value.hosted_endpoint.exposed)) process.exitCode = 1
  }).catch(error => { console.error(error.message); process.exitCode = 1 })
}
