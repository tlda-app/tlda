// server.yaml durations carry their unit, and the deployment configs this repo
// ships load through the real schema.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import YAML from 'yaml'

import { parseDurationMs, parseBatchWindowMs } from '../../shared/inbox-attention.mjs'
// Loaded through the REAL validator, not `YAML.parse`: the top-level keys are a
// closed allow-list, and a test that only parsed the file once passed while
// every deployment's server.yaml would have thrown at startup.
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

const repoRoot = join(import.meta.dirname, '..', '..')
const deploymentsDir = join(repoRoot, 'config', 'deployments')
const DEPLOYMENTS = readdirSync(deploymentsDir, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .filter(name => { try { readFileSync(join(deploymentsDir, name, 'server.yaml')); return true } catch { return false } })

// A bare number is an error, not a default in some unit you have to guess.
test('a bare number is not a duration', () => {
  assert.equal(parseDurationMs('5'), null)
  assert.equal(parseDurationMs(5), null)
  assert.equal(parseDurationMs(''), null)
  assert.equal(parseDurationMs(null), null)
  assert.equal(parseDurationMs('soon'), null)
})

test('units are honoured', () => {
  assert.equal(parseDurationMs('5s'), 5000)
  assert.equal(parseDurationMs('250ms'), 250)
  assert.equal(parseDurationMs('2m'), 120000)
  assert.equal(parseDurationMs('1 hour'), 3600000)
})

// One grammar, one implementation: two parsers for one notation is how the unit
// rule ends up enforced in one place and not the other.
test('the batch policy and server.yaml durations share a parser', () => {
  for (const spec of ['5s', '250ms', '2m', '1 hour', '90 seconds']) {
    assert.equal(parseBatchWindowMs(`batch(${spec})`), parseDurationMs(spec), `batch(${spec}) and a bare ${spec} must agree`)
  }
  for (const bad of ['15', 'soon', '']) {
    assert.equal(parseBatchWindowMs(`batch(${bad})`), null)
    assert.equal(parseDurationMs(bad), null)
  }
})

// loadServerConfig() runs at module scope in unified-server.mjs, so a shipped
// config the schema refuses does not degrade: the server does not start.
test('the deployment configs this repo ships actually load', () => {
  assert.ok(DEPLOYMENTS.length >= 4, `expected the shipped deployments, found ${DEPLOYMENTS.join(', ')}`)
  for (const env of DEPLOYMENTS) {
    const raw = YAML.parse(readFileSync(join(deploymentsDir, env, 'server.yaml'), 'utf8')) || {}
    assert.doesNotThrow(() => validateServerConfigTopLevel(raw, `${env}/server.yaml`), `${env}/server.yaml does not pass the server config schema; the server would not start`)
  }
})

test('current broker acknowledgment durations require a unit', () => {
  const broker = { url: 'nats://127.0.0.1:4222', maxBytes: 268435456, maxAge: '168h', duplicateWindow: '2m', ackWait: '5s' }
  assert.doesNotThrow(() => validateServerConfigTopLevel({ broker }, 'server.yaml'))
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...broker, ackWait: 5 } }, 'server.yaml'), /ackWait/)
})

test('the retired notifications key is rejected regardless of its old duration shape', () => {
  for (const ackTimeout of ['5s', 5]) {
    assert.throws(() => validateServerConfigTopLevel({ notifications: { ackTimeout } }, 'server.yaml'), /unknown.*notifications/i)
  }
})
