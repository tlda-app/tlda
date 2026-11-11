import assert from 'node:assert/strict'
import test from 'node:test'

import { evictNoticeFor, exitCodeForEvictNotice } from './evict-notice.mjs'

const me = { bootId: 1000, installPath: '/srv/tlda/daemon' }

test('a refusal is this daemon\'s only when it names this boot and this install', () => {
  assert.equal(evictNoticeFor({ refused_boot_id: 1000, refused_install_path: '/srv/tlda/daemon' }, me), 'refused')
  assert.equal(evictNoticeFor({ refused_boot_id: 1000, refused_install_path: '/tmp/rogue/daemon' }, me), null, 'another install that copied this boot')
  assert.equal(evictNoticeFor({ refused_boot_id: 2000, refused_install_path: '/srv/tlda/daemon' }, me), null, 'another boot')
  assert.equal(evictNoticeFor({ refused_boot_id: 1000 }, me), 'refused', 'a server that names no install')
})

test('a replacement sends away every daemon but the one it names', () => {
  assert.equal(evictNoticeFor({ replaced_by_boot_id: 3000 }, me), 'replaced')
  assert.equal(evictNoticeFor({ replaced_by_boot_id: 1000 }, me), null)
  assert.equal(evictNoticeFor({ reason: 'server restarted' }, me), null)
})

test('a refused daemon exits 75, so whoever started it sees it did not start; a replaced one exits 0', () => {
  // 2026-11-11 21:46Z: a hand-started daemon was refused, exited 0, and the
  // Mini ran no daemon for four minutes with nothing saying so.
  assert.equal(exitCodeForEvictNotice('refused'), 75)
  assert.equal(exitCodeForEvictNotice('replaced'), 0)
})
