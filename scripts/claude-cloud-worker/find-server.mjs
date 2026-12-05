#!/usr/bin/env node
// Finds this tailnet's tlda server for a Claude cloud session, so the cloud
// environment needs no server address: it is set up before the server exists,
// and the name Tailscale gives the server is only a request (a tailnet that
// once ran one hands the next a suffixed name).
//
// TLDA_FLEET_SERVER, when set, is the answer and nothing is probed. Otherwise
// the candidates are the online peers tagged tag:tlda-server, or every online
// peer when none carries the tag, and the server is the one candidate whose
// /api/health answers ok:true. Requests go through the environment's proxy
// (tailnet-hook.sh and setup.sh point it at tailscaled), so run under
// NODE_USE_ENV_PROXY=1.
//
// As a command, prints the server's origin on stdout and exits 0, or prints
// what it saw on stderr and exits 1. Used by tailnet-hook.sh and join.mjs.
import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const SERVER_TAG = 'tag:tlda-server'
const PROBE_TIMEOUT_MS = 5000

export function tailscaleStatus() {
  return new Promise((resolve, reject) => execFile('tailscale', ['status', '--json'], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`\`tailscale status --json\` failed: ${(stderr || error.message).trim().split('\n').slice(-1)[0]}`))
    try { resolve(JSON.parse(stdout)) } catch { reject(new Error('`tailscale status --json` printed something that is not JSON')) }
  }))
}

// What GET <origin>/api/health answered, as { ok, answer } with answer a short
// description of the response or the error.
export async function probeHealth(origin, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { body = null /* not JSON: reported below with its first bytes */ }
    if (response.ok && body?.ok === true) return { ok: true, answer: 'ok:true' }
    return { ok: false, answer: `HTTP ${response.status}${body ? `, ok:${JSON.stringify(body.ok ?? null)}` : `, not JSON: ${JSON.stringify(text.slice(0, 80))}`}` }
  } catch (error) {
    return { ok: false, answer: error.cause?.code || error.cause?.message || error.message }
  }
}

const peerName = peer => (peer.DNSName || '').replace(/\.$/, '') || peer.HostName || '(unnamed)'

export async function resolveFleetServer({ env = process.env, readStatus = tailscaleStatus, probe = probeHealth, now = () => new Date() } = {}) {
  const override = env.TLDA_FLEET_SERVER
  if (override) {
    if (!/^https?:\/\/[^/]+$/.test(override)) throw new Error(`TLDA_FLEET_SERVER is set but is not an origin (got ${JSON.stringify(override)})`)
    return { server: override, source: 'TLDA_FLEET_SERVER' }
  }
  const at = now().toISOString().slice(11, 19) + 'Z'
  const status = await readStatus()
  if (status?.BackendState !== 'Running') throw new Error(`no tlda server found at ${at}: this session is not on the tailnet (tailscale BackendState ${JSON.stringify(status?.BackendState ?? null)})`)
  const peers = Object.values(status.Peer || {})
  const online = peers.filter(peer => peer.Online && peer.DNSName)
  const tagged = online.filter(peer => (peer.Tags || []).includes(SERVER_TAG))
  const candidates = tagged.length ? tagged : online
  const answers = await Promise.all(candidates.map(async peer => {
    const origin = `https://${peerName(peer)}`
    return { peer: peerName(peer), origin, ...await probe(origin) }
  }))
  const healthy = answers.filter(answer => answer.ok)
  if (healthy.length === 1) return { server: healthy[0].origin, source: tagged.length ? SERVER_TAG : 'probe of every online peer' }
  const offline = peers.filter(peer => !peer.Online).map(peerName)
  const seen = [
    `${peers.length} peer${peers.length === 1 ? '' : 's'}, ${online.length} online`,
    offline.length ? `offline: ${offline.join(', ')}` : null,
    tagged.length ? `tagged ${SERVER_TAG}: ${tagged.map(peerName).join(', ')}` : `none online tagged ${SERVER_TAG}, so every online peer was probed`,
    answers.length ? `GET /api/health: ${answers.map(answer => `${answer.peer} → ${answer.answer}`).join('; ')}` : null,
  ].filter(Boolean).join('; ')
  if (healthy.length > 1) throw new Error(`more than one tlda server answered at ${at} (${healthy.map(answer => answer.origin).join(', ')}); TLDA_FLEET_SERVER, when set, chooses one. Seen: ${seen}`)
  throw new Error(`no tlda server found on the tailnet at ${at}. Seen: ${seen}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write((await resolveFleetServer()).server + '\n')
  } catch (error) {
    process.stderr.write(error.message + '\n')
    process.exit(1)
  }
}
