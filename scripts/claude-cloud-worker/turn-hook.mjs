#!/usr/bin/env node
// UserPromptSubmit / Stop: no transcript, prompt text, secret output or retry.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { cloudSessionThread } from '../hosted-mcp-bridge.mjs'
import { checkRuntime, validateServer } from '../cloud-fleet.mjs'

export async function reportHook(input, environment = process.env, fetchImpl = fetch) {
  if (environment.CLAUDE_CODE_REMOTE !== 'true' || !['TLDA_FLEET_SERVER', 'TLDA_HOSTED_RECIPIENT', 'TLDA_HOSTED_TOKEN'].every(k => environment[k])) return { skipped: true }
  const thread = cloudSessionThread(environment)
  if (!thread || !input || !['UserPromptSubmit', 'Stop'].includes(input.hook_event_name) || typeof input.prompt_id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(input.prompt_id)) throw new Error('Missing cloud session or hook prompt_id')
  if (!/^fleet:[\w-]+$/.test(environment.TLDA_HOSTED_RECIPIENT) || environment.TLDA_HOSTED_TOKEN.length < 32 || /[\r\n]/.test(environment.TLDA_HOSTED_TOKEN)) throw new Error('Invalid worker binding inputs')
  checkRuntime(environment)
  const origin = validateServer(environment.TLDA_FLEET_SERVER), id = randomUUID()
  const version = '2026-07-28', meta = 'io.modelcontextprotocol/'
  // One authenticated report, not an extra binding probe. The server requires
  // this exact thread and derives the recipient solely from its bearer binding.
  const response = await fetchImpl(origin + '/mcp/hosted', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + environment.TLDA_HOSTED_TOKEN,
      'MCP-Protocol-Version': version, 'MCP-Method': 'tools/call', 'MCP-Name': 'report_turn' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'report_turn', arguments: {
      phase: input.hook_event_name === 'UserPromptSubmit' ? 'start' : 'end', hosted_thread_id: thread, prompt_id: input.prompt_id,
    }, _meta: { [meta + 'protocolVersion']: version, [meta + 'clientInfo']: { name: 'tlda-turn-hook', version: '1.0.0' }, [meta + 'clientCapabilities']: {} } } }),
  })
  if (!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('Turn report refused')
  const result = await response.json(), value = result.result?.structuredContent
  if (result.id !== id || result.error || result.result?.resultType !== 'complete' || value?.recipient_id !== environment.TLDA_HOSTED_RECIPIENT || value?.hosted_thread_id !== thread || typeof value.applied !== 'boolean') throw new Error('Turn report not confirmed')
  return value
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // Do not even read hook input when this is not a configured worker.
    if (process.env.CLAUDE_CODE_REMOTE === 'true' && ['TLDA_FLEET_SERVER', 'TLDA_HOSTED_RECIPIENT', 'TLDA_HOSTED_TOKEN'].every(k => process.env[k])) {
      await reportHook(JSON.parse(readFileSync(0, 'utf8')))
    }
  } catch {
    // Exit 0 never blocks a prompt or continues a Stop hook. Still distinguish
    // failed reporting from success, without echoing payloads or credentials.
    console.error('tlda turn report failed; roster evidence was not confirmed')
  }
}
