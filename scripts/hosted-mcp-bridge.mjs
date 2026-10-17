#!/usr/bin/env node
// Stdio MCP bridge from an initialize-based client (Claude Code) to the hosted
// adapter's 2026-07-28 HTTP surface, which has no initialize handshake. It
// forwards tools/list and tools/call for one injected binding and nothing else:
// no registration, subscription, polling or wake. See docs/claude-cloud-workers.md.
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { checkRuntime, validateServer } from './cloud-fleet.mjs'
import { IMAGE_DELIVERY_MAX_BYTES } from '../shared/image-attachments.mjs'

const VERSION = '2026-07-28'
const META = 'io.modelcontextprotocol/'
// Inbox carries verified images inline as base64, bounded by the server's own
// delivery budget; the remainder covers the text batch.
const MAX_RESPONSE_BYTES = Math.ceil(IMAGE_DELIVERY_MAX_BYTES * 4 / 3) + 2 * 1024 * 1024

class BridgeError extends Error {
  constructor(message, data) { super(message); this.data = data }
}

async function boundedJSON(response) {
  const contentType = response.headers.get('content-type') || ''
  if (!/^application\/json(?:;|$)/i.test(contentType)) {
    await response.body?.cancel()
    throw new BridgeError(`Hosted adapter answered HTTP ${response.status} with content type "${contentType || 'none'}", not JSON; this URL is not serving /mcp/hosted`)
  }
  const chunks = []; let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_RESPONSE_BYTES) throw new BridgeError(`Hosted response exceeded ${MAX_RESPONSE_BYTES} bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createHostedBridge({ server, recipient, thread, token, fetchImpl = fetch, clientVersion = '1.0.0' }) {
  const origin = validateServer(server)
  if (typeof token !== 'string' || token.length < 32 || /[\r\n]/.test(token)) throw new Error('TLDA_HOSTED_TOKEN must hold the binding\'s scoped credential (at least 32 characters)')
  if (typeof recipient !== 'string' || !/^fleet:[\w-]+$/.test(recipient)) throw new Error(`TLDA_HOSTED_RECIPIENT must be a canonical fleet:<id>; got ${JSON.stringify(recipient ?? null)}`)
  if (typeof thread !== 'string' || !thread.trim()) throw new Error('TLDA_HOSTED_THREAD_ID must name the binding\'s hosted thread')

  async function rpc(method, params = {}) {
    const id = randomUUID()
    const body = { jsonrpc: '2.0', id, method, params: { ...params, _meta: { [META + 'protocolVersion']: VERSION, [META + 'clientInfo']: { name: 'tlda-hosted-bridge', version: clientVersion }, [META + 'clientCapabilities']: {} } } }
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': VERSION, 'MCP-Method': method }
    if (method === 'tools/call') headers['MCP-Name'] = params.name
    const response = await fetchImpl(origin + '/mcp/hosted', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000), headers, body: JSON.stringify(body) })
    const value = await boundedJSON(response)
    if (value?.jsonrpc !== '2.0' || value.id !== id) throw new BridgeError(`Hosted ${method} returned HTTP ${response.status} without a matching JSON-RPC response`)
    // The adapter's errors are written for the client; relay them whole.
    if (value.error) throw new BridgeError(`Hosted ${method} refused (HTTP ${response.status}, code ${value.error.code}): ${value.error.message}`, value.error.data)
    const { resultType, ...result } = value.result || {}
    if (resultType !== 'complete') throw new BridgeError(`Hosted ${method} returned HTTP ${response.status} with resultType ${JSON.stringify(resultType ?? null)}, not "complete"`)
    return result
  }

  // Each tool call first confirms the server still maps this credential to the
  // injected recipient/thread, as scripts/cloud-fleet.mjs does.
  async function verifyBinding() {
    const result = await rpc('tools/call', { name: 'hosted_binding', arguments: {} })
    const bound = result.structuredContent
    if (bound?.recipient_id !== recipient || bound?.hosted_thread_id !== thread) {
      throw new BridgeError(`Server binds this credential to ${JSON.stringify(bound?.recipient_id ?? null)} / ${JSON.stringify(bound?.hosted_thread_id ?? null)}, not the injected ${recipient} / ${thread}; no tool was called`)
    }
    return result
  }

  async function handle(message) {
    const { method, params } = message
    if (method === 'initialize') {
      const discovered = await rpc('server/discover')
      await verifyBinding()
      return {
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'tlda-hosted', version: clientVersion },
        ...(discovered.instructions ? { instructions: discovered.instructions } : {}),
      }
    }
    if (method === 'ping') return {}
    if (method === 'tools/list') return { tools: (await rpc('tools/list')).tools }
    if (method === 'tools/call') {
      const verified = await verifyBinding()
      if (params?.name === 'hosted_binding') return verified
      return await rpc('tools/call', { name: params?.name, arguments: params?.arguments ?? {} })
    }
    throw Object.assign(new BridgeError(`Method not supported by the hosted bridge: ${method}`), { code: -32601 })
  }

  return { handle }
}

export function serveStdio(bridge, { input = process.stdin, output = process.stdout } = {}) {
  const write = value => output.write(JSON.stringify(value) + '\n')
  const lines = createInterface({ input, crlfDelay: Infinity })
  const pending = new Set()
  lines.on('line', line => {
    if (!line.trim()) return
    let message
    try { message = JSON.parse(line) } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }) }
    // Notifications (no id) need no answer; initialized and cancellation carry
    // nothing the hosted surface can use.
    if (message.id === undefined || message.id === null) return
    const work = bridge.handle(message).then(
      result => write({ jsonrpc: '2.0', id: message.id, result }),
      error => write({ jsonrpc: '2.0', id: message.id, error: { code: error.code ?? -32603, message: error.message, ...(error.data ? { data: error.data } : {}) } }),
    ).finally(() => pending.delete(work))
    pending.add(work)
  })
  return new Promise(resolve => lines.on('close', () => Promise.allSettled([...pending]).then(resolve)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkRuntime(process.env)
    const bridge = createHostedBridge({ server: process.env.TLDA_FLEET_SERVER, recipient: process.env.TLDA_HOSTED_RECIPIENT, thread: process.env.TLDA_HOSTED_THREAD_ID, token: process.env.TLDA_HOSTED_TOKEN })
    await serveStdio(bridge)
  } catch (error) {
    console.error(`tlda hosted bridge: ${error.message}`)
    process.exitCode = 1
  }
}
