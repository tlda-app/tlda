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

// Claude Code does not document whether stdio MCP servers start before or
// after SessionStart hooks, and it does not retry a stdio server that fails to
// start. The handshake therefore waits for the network a session hook may still
// be bringing up, inside Claude Code's 30-second MCP startup timeout.
const DEFAULT_CONNECT_WAIT_MS = 25000

class BridgeError extends Error {
  constructor(message, data) { super(message); this.data = data }
}

// A cloud session's own id, in the session_ form the dispatcher binds.
export function cloudSessionThread(environment = process.env) {
  const id = environment.CLAUDE_CODE_REMOTE_SESSION_ID
  return typeof id === 'string' && /^(?:session|cse)_[A-Za-z0-9]+$/.test(id) ? id.replace(/^cse_/, 'session_') : undefined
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

export function createHostedBridge({ server, recipient, thread, token, fetchImpl = fetch, clientVersion = '1.0.0', connectWaitMs = DEFAULT_CONNECT_WAIT_MS, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const origin = validateServer(server)
  if (typeof token !== 'string' || token.length < 32 || /[\r\n]/.test(token)) throw new Error('TLDA_HOSTED_TOKEN must hold the binding\'s scoped credential (at least 32 characters)')
  if (recipient !== undefined && (typeof recipient !== 'string' || !/^fleet:[\w-]+$/.test(recipient))) throw new Error(`TLDA_HOSTED_RECIPIENT must be a canonical fleet:<id>; got ${JSON.stringify(recipient ?? null)}`)
  if (typeof thread !== 'string' || !thread.trim()) throw new Error('No hosted thread: set TLDA_HOSTED_THREAD_ID, or run inside a cloud session, whose CLAUDE_CODE_REMOTE_SESSION_ID supplies it')

  async function rpc(method, params = {}, timeoutMs = 60000) {
    const id = randomUUID()
    const body = { jsonrpc: '2.0', id, method, params: { ...params, _meta: { [META + 'protocolVersion']: VERSION, [META + 'clientInfo']: { name: 'tlda-hosted-bridge', version: clientVersion }, [META + 'clientCapabilities']: {} } } }
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': VERSION, 'MCP-Method': method, 'X-Tlda-Hosted-Thread': thread }
    if (method === 'tools/call') headers['MCP-Name'] = params.name
    let response
    try {
      response = await fetchImpl(origin + '/mcp/hosted', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers, body: JSON.stringify(body) })
    } catch (error) {
      // No HTTP response at all: the route to the server is not there (yet).
      throw Object.assign(new BridgeError(`Could not reach ${origin}: ${error.cause?.code || error.cause?.message || error.message}`), { unreachable: true })
    }
    const value = await boundedJSON(response)
    // Authentication and origin refusals precede JSON-RPC and carry a bare error.
    if (value?.jsonrpc !== '2.0' && typeof value?.error === 'string') throw new BridgeError(`Hosted ${method} refused (HTTP ${response.status}): ${value.error}`)
    if (value?.jsonrpc !== '2.0' || value.id !== id) throw new BridgeError(`Hosted ${method} returned HTTP ${response.status} without a matching JSON-RPC response`)
    // The adapter's errors are written for the client; relay them whole.
    if (value.error) throw new BridgeError(`Hosted ${method} refused (HTTP ${response.status}, code ${value.error.code}): ${value.error.message}`, value.error.data)
    const { resultType, ...result } = value.result || {}
    if (resultType !== 'complete') throw new BridgeError(`Hosted ${method} returned HTTP ${response.status} with resultType ${JSON.stringify(resultType ?? null)}, not "complete"`)
    return result
  }

  // Each tool call first confirms the server still maps this credential to the
  // session. Discover a cloud recipient once from that verified session, then
  // pin it so a later binding change cannot silently change this bridge's seat.
  async function verifyBinding() {
    const result = await rpc('tools/call', { name: 'hosted_binding', arguments: {} })
    const bound = result.structuredContent
    if (!/^fleet:[\w-]+$/.test(bound?.recipient_id || '') || (recipient !== undefined && bound.recipient_id !== recipient) || bound?.hosted_thread_id !== thread) {
      throw new BridgeError(`Server binds this credential to ${JSON.stringify(bound?.recipient_id ?? null)} / ${JSON.stringify(bound?.hosted_thread_id ?? null)}, not the injected ${recipient} / ${thread}; no tool was called`)
    }
    recipient ??= bound.recipient_id
    return result
  }

  async function handle(message) {
    const { method, params } = message
    if (method === 'initialize') {
      // Only an absent route is waited out; any answer from the server,
      // including a refusal, is final.
      const started = now()
      let discovered
      for (let attempt = 1; ; attempt++) {
        try { discovered = await rpc('server/discover', {}, Math.max(1000, Math.min(10000, connectWaitMs - (now() - started)))); break } catch (error) {
          const waited = now() - started
          if (!error.unreachable) throw error
          if (waited >= connectWaitMs) throw new BridgeError(`${error.message}; still unreachable after ${attempt} attempt${attempt === 1 ? '' : 's'} over ${Math.round(waited / 1000)}s, so the tlda tools are not loaded. Once the server is reachable, reconnect with /mcp`)
          await sleep(Math.min(1000, connectWaitMs - waited))
        }
      }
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

// Also run by scripts/claude-cloud-worker/join.mjs for a session that has not
// been given an account cloud machine, so existing workers keep this path.
export async function runBridge() {
  try {
    checkRuntime(process.env)
    const ownSession = cloudSessionThread()
    const bridge = createHostedBridge({ server: process.env.TLDA_FLEET_SERVER, recipient: ownSession ? undefined : process.env.TLDA_HOSTED_RECIPIENT, thread: ownSession || process.env.TLDA_HOSTED_THREAD_ID, token: process.env.TLDA_HOSTED_TOKEN })
    await serveStdio(bridge)
  } catch (error) {
    console.error(`tlda hosted bridge: ${error.message}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runBridge()
