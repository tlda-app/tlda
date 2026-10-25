// The host a preview advertises. With TLS, the MagicDNS name first (it resolves
// on every tailnet device), then the 100.x IP, each only when the dev cert
// covers it, so no cert-mismatch URL is ever printed.
//
// Without TLS the preview is plain http, and a host NAME can be pinned to https
// by any server on it: every tlda with TLS sends Strict-Transport-Security, and
// HSTS is per host name, not per port. Once a browser has loaded one https tlda
// on the MagicDNS name, http://<that name>:<any port> fails with an SSL protocol
// error. An IP address is never pinned, so an http preview advertises the IP.
export function pickReachableHost({ hasTls, sans = { dns: new Set(), ips: new Set() }, magic = null, ip = null }) {
  const scheme = hasTls ? 'https' : 'http'
  if (!hasTls) {
    if (ip) return { scheme, host: ip, shareable: true, kind: 'tailscale-ip' }
    if (magic) return { scheme, host: magic, shareable: true, kind: 'magicdns',
      warn: `no 100.x IP; http on ${magic} fails in any browser that has loaded an https tlda on that name` }
  } else {
    if (magic && sans.dns.has(magic)) return { scheme, host: magic, shareable: true, kind: 'magicdns' }
    if (ip && sans.ips.has(ip)) return { scheme, host: ip, shareable: true, kind: 'tailscale-ip' }
    if (ip) return { scheme, host: ip, shareable: true, kind: 'tailscale-ip-uncerted',
      warn: `cert has no SAN for ${ip} — the browser will warn` }
  }
  return { scheme, host: 'localhost', shareable: false, kind: 'localhost',
    reason: 'no Tailscale MagicDNS name or 100.x IP on this machine' }
}
