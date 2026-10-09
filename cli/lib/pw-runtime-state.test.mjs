import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { PW_RUNTIME_DIR, DEFAULT_LEASE_FILE, acquireLease, listLeases } from './resource-leases.mjs'
import { PW_LOCK_DIR, TOUCH_DIR, releaseMissVerdict } from './pw.mjs'

// Pool runtime state (locks, lease store, last-touch records) resolves to one
// on-disk root every seat can write. Regression: the lease store and touch dir
// used to live under ~/.config/tlda, where fenced seats got EPERM —
// acquisition succeeded while the ownership records silently never landed,
// leaving the new tab reclaimable on any reclaim pass.
test('runtime root is the single canonical constant', () => {
  assert.equal(PW_RUNTIME_DIR, '/tmp/tlda-pw-runtime')
})

test('lease store, lock dir, and touch dir share the canonical root', () => {
  assert.equal(basename(DEFAULT_LEASE_FILE), 'dev-resource-leases.json')
  assert.equal(dirname(DEFAULT_LEASE_FILE), PW_RUNTIME_DIR)
  assert.equal(PW_LOCK_DIR, PW_RUNTIME_DIR)
  assert.equal(TOUCH_DIR, join(PW_RUNTIME_DIR, 'pw-touch'))
})

test('lease store round-trips at an arbitrary file path', () => {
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

test('release miss on an empty list with the browser up states up explicitly', () => {
  const verdict = releaseMissVerdict({ found: false, tabCount: 0, sessionState: true, session: 'shared' })
  assert.match(verdict.text, /could not read tabs/)
  assert.match(verdict.text, /browser is up/)
  assert.match(verdict.text, /exhausted read/)
  assert.equal(verdict.error, true)
  assert.equal(verdict.exit, 1)
})

test('release miss on an empty list with unknown session states unknown explicitly', () => {
  const verdict = releaseMissVerdict({ found: false, tabCount: 0, sessionState: null, session: 'shared' })
  assert.match(verdict.text, /could not read tabs/)
  assert.match(verdict.text, /state unknown/)
  assert.match(verdict.text, /exhausted read/)
  assert.equal(verdict.error, true)
  assert.equal(verdict.exit, 1)
})

// Behavioral: drive the real `pw release` against a stub daemon that reports
// the session up but yields no tabs. Must exit nonzero (never a false
// absence) with the session lock released. Isolated by construction: stub
// PLAYWRIGHT_CLI_BIN (no browser touched) and a probe TLDA_PW_SESSION whose
// lock file is unique to this test.
test('release against an unreadable live session fails nonzero with unlock executed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-release-unreadable-'))
  const stub = join(dir, 'playwright-cli-stub.sh')
  writeFileSync(stub, '#!/bin/sh\nfor a in "$@"; do\n  case "$a" in\n    list) printf -- "- %s:\\n  - status: open\\n" "$TLDA_PW_SESSION"; exit 0;;\n    tab-list) exit 0;;\n  esac\ndone\nexit 0\n')
  chmodSync(stub, 0o755)
  const probe = `probe-rel-${process.pid}`
  const lockPath = join(PW_RUNTIME_DIR, `.pw.${probe}.lock`)
  const tldaDev = fileURLToPath(new URL('../tlda-dev.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [tldaDev, 'pw', 'release'], {
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      TLDA_PW_SESSION: probe,
      TLDA_PW_ALLOW_ISOLATED_SESSION: '1',
      PLAYWRIGHT_CLI_BIN: stub,
    },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr || '', /could not read tabs/)
  assert.match(result.stderr || '', /browser is up/)
  assert.equal(existsSync(lockPath), false)
})
