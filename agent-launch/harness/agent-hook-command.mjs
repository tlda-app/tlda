import fs from 'fs'
import path from 'path'
import { getRwToken } from '../../shared/config.mjs'

// The command every harness hook runs: one curl that posts the hook payload
// from stdin to the server's /api/fleet/agent-hook and prints the response,
// which is exactly the harness's hook output or nothing
// (server/lib/agent-hook.mjs). It replaced a node script per hook, which on a
// loaded Mini meant a steady stream of node starts from every agent.
//
// curl -f prints nothing on an HTTP error, `|| true` keeps the exit status 0,
// and -s keeps curl's own messages out of the agent's terminal. -k matches the
// agents' NODE_TLS_REJECT_UNAUTHORIZED=0 for the tailnet server. The token
// is read from a header file rather than the command line, so it does not
// appear in process listings.

function sh(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

// Written by the launcher on this machine, readable by the agents it starts
// (the same fence temp directory that holds the copied CA certificate).
export function writeHookAuthHeader(dir, token = getRwToken()) {
  if (!token) return null
  const file = path.join(dir, 'agent-hook-auth.header')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, `Authorization: Bearer ${token}\n`, { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  return file
}

export function agentHookCommand({ api, fleetId, dnsAlias = null, headerFile = null, presenceOnly = false }) {
  if (!api || !fleetId) return null
  const url = new URL('/api/fleet/agent-hook', api)
  url.searchParams.set('agent', fleetId)
  if (presenceOnly) url.searchParams.set('mode', 'presence-only')
  const parts = ['curl', '-sfk', '--max-time', '2', '-H', sh('content-type: application/json')]
  if (headerFile) parts.push('-H', sh(`@${headerFile}`))
  if (dnsAlias?.host && dnsAlias?.address && url.hostname === dnsAlias.host) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    parts.push('--resolve', sh(`${dnsAlias.host}:${port}:${dnsAlias.address}`))
  }
  parts.push('--data-binary', '@-', sh(url.toString()))
  return `${parts.join(' ')} || true`
}
