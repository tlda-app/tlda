// A daemon-only ship on 2026-11-11 was refused because each release reported
// its own directory as its install, so the upgrade looked like a second install
// while the old daemon's goodbye was lost. These are real directories and a
// real symlink, flipped between two releases as the deploy hook does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { daemonHelloDecision, daemonInstallIdentity } from './daemon-identity.mjs'

function deployLayout(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-install-identity-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const release = sha => {
    const root = join(base, 'testing-releases', sha)
    mkdirSync(join(root, 'bin'), { recursive: true })
    return root
  }
  const current = join(base, 'testing-current')
  const point = root => {
    try { unlinkSync(current) } catch { /* first release */ }
    symlinkSync(root, current)
  }
  return { base, release, current, point }
}

// What a daemon started through the symlink reports, as bin/fleet-daemon.mjs
// computes it: the tree it runs from is the symlink's target.
function identityOf(current, runtimeRoot, declared = true) {
  const actualRoot = realpathSync(current)
  return daemonInstallIdentity({
    scriptRealPath: join(actualRoot, 'bin', 'fleet-daemon.mjs'),
    actualRoot,
    runtimeRoot,
    declared,
  })
}

test('two releases behind the declared runtime root are one install, so the upgrade replaces the old boot', t => {
  const { release, current, point } = deployLayout(t)
  point(release('d22e38940'))
  const before = identityOf(current, current)
  point(release('12a29b9a5'))
  const after = identityOf(current, current)
  assert.equal(before, join(current, 'bin', 'fleet-daemon.mjs'))
  assert.equal(after, before, 'the install does not change with the release')
  // The old boot is still heard (its goodbye was lost): the newer boot of the
  // same install takes the address instead of being refused.
  assert.equal(daemonHelloDecision({
    existing: { open: true, bootId: 1000, installPath: before },
    incoming: { bootId: 2000, installPath: after },
  }), 'evict-existing')
})

test('an undeclared tree on the same machine is still another install, and is refused', t => {
  const { base, release, current, point } = deployLayout(t)
  point(release('6f647932a'))
  const deployed = identityOf(current, current)
  const rig = join(base, 'worktrees', 'dev-rig')
  mkdirSync(join(rig, 'bin'), { recursive: true })
  const rigIdentity = daemonInstallIdentity({
    scriptRealPath: join(rig, 'bin', 'fleet-daemon.mjs'), actualRoot: rig, runtimeRoot: rig, declared: false,
  })
  assert.equal(rigIdentity, join(rig, 'bin', 'fleet-daemon.mjs'))
  assert.equal(daemonHelloDecision({
    existing: { open: true, bootId: 1000, installPath: deployed },
    incoming: { bootId: 2000, installPath: rigIdentity },
  }), 'refuse')
})

test('a tree outside the declared root reports its own path, and is refused', t => {
  const { base, release, current, point } = deployLayout(t)
  point(release('6f647932a'))
  const deployed = identityOf(current, current)
  const other = join(base, 'checkout')
  mkdirSync(join(other, 'bin'), { recursive: true })
  const otherIdentity = daemonInstallIdentity({
    scriptRealPath: join(other, 'bin', 'fleet-daemon.mjs'), actualRoot: other, runtimeRoot: current, declared: true,
  })
  assert.equal(otherIdentity, join(other, 'bin', 'fleet-daemon.mjs'))
  assert.equal(daemonHelloDecision({
    existing: { open: true, bootId: 1000, installPath: deployed },
    incoming: { bootId: 2000, installPath: otherIdentity },
  }), 'refuse')
})
