import { createHmac } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import https from 'node:https'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'

const forbidden = message => Object.assign(new Error(message), { code: 'CALLBACK_DESTINATION_FORBIDDEN' })
// ipaddr.js 1.x omits these IANA special ranges. Callbacks use ordinary public
// unicast only, conservatively excluding the IPv6 protocol-assignment block.
const benchmarkV4 = ipaddr.parseCIDR('198.18.0.0/15')
const globalV6 = ipaddr.parseCIDR('2000::/3')
const specialV6 = ['2001::/23', '3fff::/20'].map(value => ipaddr.parseCIDR(value))

export function signingKey(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw new Error('Invalid webhook signing key')
  const encoded = secret.slice(6), key = Buffer.from(encoded, 'base64')
  if (key.length < 24 || key.length > 64 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) throw new Error('Webhook key must be canonical base64 encoding of 24–64 bytes')
  return key
}

export function webhookHeaders(subscription, id, body, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000))
  const secrets = [subscription.secret]
  if (subscription.previous_secret && subscription.previous_until > now) secrets.push(subscription.previous_secret)
  return {
    'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp,
    'webhook-signature': secrets.map(secret => 'v1,' + createHmac('sha256', signingKey(secret)).update(`${id}.${timestamp}.${body}`).digest('base64')).join(' '),
    'X-MCP-Subscription-Id': subscription.id,
  }
}

export function isPublicAddress(address) {
  if (typeof address !== 'string' || address.includes('%') || !ipaddr.isValid(address)) return false
  const parsed = ipaddr.process(address)
  if (parsed.range() !== 'unicast') return false
  if (parsed.kind() === 'ipv4') return !parsed.match(benchmarkV4)
  return parsed.match(globalV6) && !specialV6.some(range => parsed.match(range))
}

export function callbackUrl(value, origins) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw forbidden('Callback must use an explicitly allowed HTTPS origin')
  if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw forbidden('Callback must use a DNS hostname')
  // Only the origin may be exposed for operator approval. Callback paths,
  // queries, credentials and signing secrets must never enter diagnostics.
  if (!origins.includes(url.origin)) throw Object.assign(forbidden('Callback origin requires operator approval'), { callbackOrigin: url.origin })
  return url
}

// Pin a newly validated address on every connection, retain TLS hostname
// verification, and never use proxies, redirects, or insecure TLS fallbacks.
export async function postWebhook(value, { origins, headers, body, signal = AbortSignal.timeout(10000), resolve = lookup, readResponseBody = true } = {}) {
  const url = callbackUrl(value, origins)
  if (Buffer.byteLength(body) > 262144) throw new Error('Webhook payload exceeds 256 KiB')
  signal.throwIfAborted()
  let onAbort, records
  try {
    records = await Promise.race([
      resolve(url.hostname, { all: true, verbatim: true }),
      new Promise((_done, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }) }),
    ])
  } finally { signal.removeEventListener('abort', onAbort) }
  if (!records.length || records.some(record => !isPublicAddress(record.address))) throw forbidden('Callback resolved to a non-public address')
  signal.throwIfAborted()
  return await new Promise((resolveResult, reject) => {
    const address = records[0]
    const request = https.request(url, {
      method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      agent: false, servername: url.hostname, rejectUnauthorized: true, signal,
      lookup: (_host, options, done) => options.all ? done(null, [address]) : done(null, address.address, address.family),
    }, response => {
      // Delivery needs only the status; a slow, broken, or oversized body must
      // not turn a definitive 410/413 (or accepted event) into a retry.
      if (!readResponseBody || response.statusCode < 200 || response.statusCode >= 300) {
        resolveResult({ status: response.statusCode, body: '' })
        response.destroy()
        return
      }
      const chunks = []; let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 65536) response.destroy(new Error('Webhook response exceeds 64 KiB'))
        else chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => resolveResult({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('error', reject)
    request.end(body)
  })
}
