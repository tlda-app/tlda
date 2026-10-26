import test from 'node:test'
import assert from 'node:assert/strict'
import { isLocalWss } from './resilient-ws.mjs'

test('only this machine is exempt from certificate verification', () => {
  for (const url of ['wss://127.0.0.1:5176/nats', 'wss://localhost/ws/fleet', 'wss://localhost:8443']) assert.equal(isLocalWss(url), true, url)
  for (const url of [
    'wss://localhost.example/nats', 'wss://localhost.attacker.test:443/nats', 'wss://127.0.0.1.example/nats',
    'wss://user@evil.test/?localhost', 'wss://[::1]:5176/ws/fleet', 'ws://127.0.0.1:5176/nats', 'wss://tlda.example.ts.net/nats', 'not a url',
  ]) assert.equal(isLocalWss(url), false, url)
})
