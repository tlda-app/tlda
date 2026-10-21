import { execFileSync, execSync } from 'child_process'
import { networkInterfaces } from 'os'

export function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

export function isTailscaleIPv4(ip) {
  const parts = String(ip || '').split('.').map(n => Number(n))
  return parts.length === 4 &&
    parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) &&
    parts[0] === 100 &&
    parts[1] >= 64 &&
    parts[1] <= 127
}

export function findTailscaleIPv4(interfaces = networkInterfaces()) {
  const ips = []
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (entry?.family === 'IPv4' && !entry.internal && isTailscaleIPv4(entry.address)) {
        ips.push(entry.address)
      }
    }
  }
  return ips[0] || null
}

// RFC1918 private LAN ranges: 10.0.0.0/8, 172.16.0.0/12 (172.16–31), 192.168.0.0/16.
// Tailscale CGNAT (100.64–127) is NOT in any of these, so it can never match here —
// no double-count with findTailscaleIPv4.
export function isLanIPv4(ip) {
  const parts = String(ip || '').split('.').map(n => Number(n))
  if (parts.length !== 4 || !parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

export function findLanIPv4(interfaces = networkInterfaces()) {
  const ips = []
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (entry?.family === 'IPv4' && !entry.internal && isLanIPv4(entry.address)) {
        ips.push(entry.address)
      }
    }
  }
  return ips[0] || null
}

// Sharing over the LAN to another device uses the localhost mkcert cert, whose
// SANs don't cover the LAN IP — so https clients see a one-time trust prompt.
export const LAN_CERT_NOTE = 'HTTPS cert is for localhost — other devices may show a one-time cert-trust warning'

export function getFunnelUrl(run = execShell) {
  let status = null
  if (run === execShell) {
    try {
      status = execFileSync('tailscale', ['funnel', 'status'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    } catch {
      status = null
    }
  } else {
    status = run('tailscale funnel status')
  }
  const match = status?.match(/https:\/\/\S+\.ts\.net/)
  return match?.[0] || null
}

export function execShell(command) {
  try {
    return execSync(command, { encoding: 'utf8', timeout: 5000 }).trim()
  } catch {
    return null
  }
}

export function selectDocShareBase({ serverUrl, port, funnelUrl = null, tailscaleIp = null, lanIp = null, hasTls = false }) {
  const parsed = new URL(serverUrl)
  if (!isLoopbackHost(parsed.hostname)) {
    return { kind: 'configured', label: 'Configured server', base: parsed.origin, shareable: true }
  }
  if (funnelUrl) {
    return { kind: 'funnel', label: 'Funnel (public)', base: funnelUrl.replace(/\/+$/, ''), shareable: true }
  }
  const scheme = hasTls ? 'https' : 'http'
  // Tailscale is PREFERRED over LAN — its cert is valid for the tailnet host,
  // whereas the LAN IP reuses the localhost cert (trust prompt). LAN is the next
  // fallback for the same-wifi-no-Tailscale case (iPad → laptop).
  if (tailscaleIp) {
    return { kind: 'tailscale', label: 'Tailscale', base: `${scheme}://${tailscaleIp}:${port}`, shareable: true }
  }
  if (lanIp) {
    return {
      kind: 'lan', label: 'Local network', base: `${scheme}://${lanIp}:${port}`, shareable: true,
      ...(scheme === 'https' ? { note: LAN_CERT_NOTE } : {}),
    }
  }
  return {
    kind: 'unavailable',
    label: 'No shareable URL',
    base: `${scheme}://localhost:${port}`,
    shareable: false,
    reason: 'active server is localhost and no Tailscale IP/LAN IP/Funnel URL is available',
  }
}

export function selectDevShareBase({ scheme, port, tailscaleIp = null, lanIp = null }) {
  if (tailscaleIp) {
    return { kind: 'tailscale', label: 'Tailscale', base: `${scheme}://${tailscaleIp}:${port}`, shareable: true }
  }
  if (lanIp) {
    return {
      kind: 'lan', label: 'Local network', base: `${scheme}://${lanIp}:${port}`, shareable: true,
      ...(scheme === 'https' ? { note: LAN_CERT_NOTE } : {}),
    }
  }
  return {
    kind: 'unavailable',
    label: 'No shareable URL',
    base: `${scheme}://localhost:${port}`,
    shareable: false,
    reason: 'no Tailscale or LAN IPv4 interface is available on this machine',
  }
}

export function viewerLoginUrl(base, docName, token) {
  const redirect = docName ? `/?project=${docName}` : '/'
  return `${base.replace(/\/+$/, '')}/auth/login?token=${encodeURIComponent(token)}&redirect=${encodeURIComponent(redirect)}`
}

/**
 * Which login a destination actually uses, asked of the destination itself.
 *
 * `tlda project share` used to print a token-login URL for every server. On a
 * server that does not gate by token, that link carried a credential nobody
 * needs and logged its opener in as a token identity the server never checks.
 * Skip, 2026-10-21: "in servers that don't use token auth maybe don't use
 * fking tokens in share".
 *
 * The server states its own mode: `GET /api/auth/me` with no credential answers
 * 200 (`dev: true`) when token gating is off — `resolveIdentity` returns the
 * operator for every request then — and 401 when it is on. Anything else (no
 * answer, another status) is `unknown`, which is reported as unknown; it is not
 * read as "open", and it never produces a credential link.
 */
export async function detectAuthMode(base, { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const origin = String(base || '').replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${origin}/api/auth/me`, { method: 'GET', redirect: 'manual', signal: controller.signal })
    let body = null
    try { body = await res.json() } catch { /* not JSON: whatever answered is not tlda's auth route, judged below */ }
    // Only tlda's own two answers count. auth.mjs has one gate, token gating on
    // or off: off answers every request as the operator (200 with `dev: true`);
    // on answers a credential-less request `{ error: 'Unauthorized' }` (401).
    // A 401 from something else (a proxy's basic auth, another app) is not
    // token login, and a 200 that is not that JSON is not tlda: both unknown.
    if (res.status === 401 && body?.error === 'Unauthorized') return { mode: 'token', status: 401 }
    if (res.status === 200 && body?.dev === true) return { mode: 'open', status: 200, dev: true }
    return { mode: 'unknown', status: res.status, error: `HTTP ${res.status} from /api/auth/me is not a tlda auth answer` }
  } catch (e) {
    return { mode: 'unknown', status: null, error: e?.name === 'AbortError' ? `no response in ${timeoutMs / 1000}s` : (e?.message || String(e)) }
  } finally {
    clearTimeout(timer)
  }
}

/** The plain viewer URL: what a person opens under their own login, no credential in it. */
export function viewerUrl(base, docName) {
  const origin = String(base || '').replace(/\/+$/, '')
  return docName ? `${origin}/?project=${docName}` : `${origin}/`
}

/**
 * The link to print for one destination, given its answered mode.
 *
 *   open     the plain viewer URL; the server admits everyone, so there is no
 *            token to carry and none is carried.
 *   token    the token-login URL, which needs this machine's read token; with
 *            no token there is no link, only the reason.
 *   unknown  the plain viewer URL and the reason the mode is unknown; never a
 *            credential, because a credential link to a server whose mode is
 *            unknown is a fabrication either way.
 */
export function shareLinkFor({ base, docName, mode, readToken = null, reason = null }) {
  if (mode === 'open') {
    return { url: viewerUrl(base, docName), credential: false, note: 'This server does not use token login; the link carries no token.' }
  }
  if (mode === 'token') {
    if (!readToken) return { url: null, credential: false, error: 'This server uses token login and no read token is configured here. Run `tlda config auth init` to generate tokens.' }
    return { url: viewerLoginUrl(base, docName, readToken), credential: true, note: 'Token login: the link carries this machine\'s read token. Recipients can annotate but cannot present.' }
  }
  return {
    url: viewerUrl(base, docName),
    credential: false,
    warning: `Could not determine whether ${new URL(base).host} uses token login (${reason || 'no answer'}); no token link was made. If it does, this plain link will ask for a login.`,
  }
}
