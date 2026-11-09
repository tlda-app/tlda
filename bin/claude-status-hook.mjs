#!/usr/bin/env node

// Claude status hook: reports PreToolUse / Stop / StopFailure as additional
// triggers into the existing agent-status state machine (agent-runtime/
// hook-status.mjs maps the event; the server's /api/fleet/hook-status route
// forwards the body to the owning daemon untouched). Events with no
// activity edge exit silently. This script never fails: a hook that errors
// would surface hook noise in the agent's turn, so every failure mode below
// exits 0 with no stdout.
//
// Project imports are fine here: module resolution walks up from this file,
// and the sibling native-subagent-notification-hook.mjs already imports
// shared/config.mjs from the same pane environment through the same trigger.
// The mapping lives in exactly one place (hook-status.mjs, the tested
// contract) and the server URL in exactly one place (getFleetServerUrl).
//
// PreToolUse, Stop and StopFailure are installed to run in the background
// (async), so neither a tool nor the end of a turn waits on the post; each post
// carries the hook's own observation time, so a late one orders behind newer
// evidence instead of overriding it.
//
// The same request brings back the presence line (server/lib/presence-
// context.mjs): whether the human this agent works with is here and what he
// is viewing. The hook hands it to the agent as additionalContext. It is also
// installed on UserPromptSubmit and SessionStart, which carry no activity edge
// and post only to fetch that line.

import http from 'node:http'
import https from 'node:https'
import { getFleetServerUrl, getRwToken } from '../shared/config.mjs'
import { hookStatusTransition } from '../agent-runtime/hook-status.mjs'

const observedAtMs = Date.now()
const agentId = process.env.FLEET_ID
if (!agentId) process.exit(0)

let input = ''
for await (const chunk of process.stdin) input += chunk

let event
try {
  event = JSON.parse(input)
} catch {
  process.exit(0)
}

// --presence-only (the Codex install, agent-launch/harness/codex.mjs) posts no
// activity edge: Codex status comes from other evidence, and this hook only
// fetches the presence line there.
const PRESENCE_EVENTS = new Set(['UserPromptSubmit', 'SessionStart', 'PreToolUse'])
const transition = process.argv.includes('--presence-only') ? null : hookStatusTransition(event)
if (!transition && !PRESENCE_EVENTS.has(event?.hook_event_name)) process.exit(0)

function envFromDaemonKey(value) {
  return String(value || '').match(/^[^:]+:(.+)$/)?.[1] || null
}

let server = null
let token = null
try {
  server = getFleetServerUrl(envFromDaemonKey(process.env.FLEET_DAEMON_KEY))
  token = getRwToken()
} catch {
  process.exit(0)
}
if (!server) process.exit(0)

const body = JSON.stringify({
  agent_id: agentId,
  hook_event_name: event.hook_event_name,
  activity: transition?.activity ?? null,
  tool: transition?.tool ?? null,
  at_ms: observedAtMs,
})

const client = server.startsWith('https:') ? https : http
const reply = await new Promise(resolve => {
  const request = client.request(
    `${server}/api/fleet/hook-status`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      timeout: 2000,
    },
    response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        try { resolve(JSON.parse(text)) } catch { resolve(null) }
      })
    },
  )
  request.on('error', () => resolve(null))
  request.on('timeout', () => { request.destroy(); resolve(null) })
  request.end(body)
})
// Only where it is context. A Stop hook's additionalContext is feedback that
// makes Claude take another turn, so Stop and StopFailure never print it.
if (PRESENCE_EVENTS.has(event.hook_event_name) && typeof reply?.presence === 'string' && reply.presence) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext: reply.presence },
  }))
}
process.exit(0)
