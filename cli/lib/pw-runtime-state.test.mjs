import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { tmpdir } from 'node:os'

import { pwRuntimeDir, DEFAULT_LEASE_FILE, acquireLease, listLeases } from './resource-leases.mjs'
import { PW_LOCK_DIR, TOUCH_DIR } from './pw.mjs'

// Pool runtime state (locks, lease store, last-touch records) resolves to one
// on-disk root every seat can write. Regression: the lease store and touch dir
// used to live under ~/.config/tlda, where fenced seats got EPERM —
// acquisition succeeded while the ownership records silently never landed,
// leaving the new tab reclaimable on any reclaim pass.
const IMPORT_ROOT = process.env.TLDA_PW_RUNTIME_DIR || '/tmp/tlda-pw-runtime'

test('pwRuntimeDir defaults to the shared runtime dir', () => {
  const saved = process.env.TLDA_PW_RUNTIME_DIR
  delete process.env.TLDA_PW_RUNTIME_DIR
  try {
    assert.equal(pwRuntimeDir(), '/tmp/tlda-pw-runtime')
  } finally {
    if (saved === undefined) delete process.env.TLDA_PW_RUNTIME_DIR
    else process.env.TLDA_PW_RUNTIME_DIR = saved
  }
})

test('pwRuntimeDir honors TLDA_PW_RUNTIME_DIR', () => {
  const saved = process.env.TLDA_PW_RUNTIME_DIR
  process.env.TLDA_PW_RUNTIME_DIR = '/tmp/pw-rt-override-probe'
  try {
    assert.equal(pwRuntimeDir(), '/tmp/pw-rt-override-probe')
  } finally {
    if (saved === undefined) delete process.env.TLDA_PW_RUNTIME_DIR
    else process.env.TLDA_PW_RUNTIME_DIR = saved
  }
})

test('lease store, lock dir, and touch dir share the import-time root', () => {
  assert.equal(basename(DEFAULT_LEASE_FILE), 'dev-resource-leases.json')
  assert.equal(dirname(DEFAULT_LEASE_FILE), IMPORT_ROOT)
  assert.equal(PW_LOCK_DIR, IMPORT_ROOT)
  assert.equal(TOUCH_DIR, join(IMPORT_ROOT, 'pw-touch'))
})

test('lease store round-trips at an arbitrary runtime path', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'pw-lease-path-')), 'nested', 'leases.json')
  const lease = acquireLease(
    { kind: 'playwright-tab', resource_id: 'probe:tab', policy: { ttl_ms: 60_000 } },
    { file },
  )
  assert.equal(lease.resource_id, 'probe:tab')
  const listed = listLeases({ file })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].resource_id, 'probe:tab')
  assert.equal(listed[0].expired, false)
})
