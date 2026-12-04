import assert from 'node:assert/strict'
import test from 'node:test'

import { daemonRuntimeStatus } from './runtime-status.mjs'

const SHA = '6f647932a335a55dbe5d25d556c4a54f8d9af8aa'

test('a daemon\'s reported runtime sha names its release, not what its declared root points at now', () => {
  // The install path names the declared runtime root, which a deploy re-points
  // before the daemon restarts; reading the checkout there would name the next
  // release.
  const read = []
  const rows = daemonRuntimeStatus({
    daemonConnections: new Map([['mini:testing', {
      _installPath: '/srv/deploy/testing-current/bin/fleet-daemon.mjs', _hostname: 'imac', _runtimeSha: SHA, readyState: 1,
    }]]),
    localHostname: 'imac',
    resolveIdentity: path => { read.push(path); return { available: true, gitSha: 'next-release' } },
  })
  assert.deepEqual(read, [], 'the checkout is not read')
  assert.equal(rows[0].runtime_sha, SHA)
  assert.deepEqual(rows[0].identity, { available: true, gitSha: SHA, source: 'daemon-hello' })
})

test('a daemon that sends no runtime sha is read from its install path, as before', () => {
  const rows = daemonRuntimeStatus({
    daemonConnections: new Map([['imac:testing', { _installPath: '/srv/tlda/bin/fleet-daemon.mjs', _hostname: 'imac', readyState: 1 }]]),
    localHostname: 'imac',
    resolveIdentity: () => ({ available: true, gitSha: SHA }),
  })
  assert.equal(rows[0].runtime_sha, null)
  assert.deepEqual(rows[0].identity, { available: true, gitSha: SHA })
})
