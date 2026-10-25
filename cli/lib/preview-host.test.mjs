import assert from 'node:assert/strict'
import test from 'node:test'

import { pickReachableHost } from './preview-host.mjs'

const MAGIC = 'mini.example.ts.net'
const IP = '100.64.0.7'

test('an http preview advertises the tailnet IP, which no HSTS pin on the name can break', () => {
  assert.deepEqual(pickReachableHost({ hasTls: false, magic: MAGIC, ip: IP }), { scheme: 'http', host: IP, shareable: true, kind: 'tailscale-ip' })
})

test('an http preview with no IP falls back to the name and says why it may fail', () => {
  const reach = pickReachableHost({ hasTls: false, magic: MAGIC, ip: null })
  assert.equal(reach.host, MAGIC)
  assert.match(reach.warn, /https tlda on that name/)
})

test('an https preview keeps the MagicDNS name the cert covers', () => {
  const sans = { dns: new Set([MAGIC]), ips: new Set([IP]) }
  assert.deepEqual(pickReachableHost({ hasTls: true, sans, magic: MAGIC, ip: IP }), { scheme: 'https', host: MAGIC, shareable: true, kind: 'magicdns' })
})

test('an https preview whose cert lacks the name uses the covered IP, else warns', () => {
  assert.equal(pickReachableHost({ hasTls: true, sans: { dns: new Set(), ips: new Set([IP]) }, magic: MAGIC, ip: IP }).kind, 'tailscale-ip')
  assert.equal(pickReachableHost({ hasTls: true, sans: { dns: new Set(), ips: new Set() }, magic: MAGIC, ip: IP }).kind, 'tailscale-ip-uncerted')
})

test('no tailnet at all is not shareable', () => {
  assert.equal(pickReachableHost({ hasTls: false }).shareable, false)
})
