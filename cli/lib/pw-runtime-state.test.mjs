import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { tmpdir } from 'node:os'

import { pwRuntimeDir, DEFAULT_LEASE_FILE, acquireLease, listLeases } from './resource-leases.mjs'
import { PW_LOCK_DIR, TOUCH_DIR, releaseMissVerdict } from './pw.mjs'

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

// Release must never report absence on an unreadable list: tab-list can come
// back empty during the intermittent snapshot hang even though tabs exist.
// Regression: release used an unretried listTabs and printed 'no window of
// mine to park' on any miss, including wedged reads.
test('release miss with a found tab needs no verdict', () => {
  assert.equal(releaseMissVerdict({ found: true, tabCount: 2, sessionState: true, session: 'shared' }), null)
})

test('release miss on a readable list reports nothing to park, exit 0', () => {
  const verdict = releaseMissVerdict({ found: false, tabCount: 3, sessionState: true, session: 'shared' })
  assert.equal(verdict.text, 'no window of mine to park')
  assert.equal(verdict.error, false)
  assert.equal(verdict.exit, 0)
})

test('release miss on an empty list with the browser down exits 0', () => {
  const verdict = releaseMissVerdict({ found: false, tabCount: 0, sessionState: false, session: 'shared' })
  assert.match(verdict.text, /went down/)
  assert.equal(verdict.error, false)
  assert.equal(verdict.exit, 0)
})

for (const sessionState of [true, null]) {
  test(`release miss on an empty list with session ${sessionState === null ? 'unknown' : 'up'} fails nonzero`, () => {
    const verdict = releaseMissVerdict({ found: false, tabCount: 0, sessionState, session: 'shared' })
    assert.match(verdict.text, /could not read tabs/)
    assert.equal(verdict.error, true)
    assert.equal(verdict.exit, 1)
  })
}
