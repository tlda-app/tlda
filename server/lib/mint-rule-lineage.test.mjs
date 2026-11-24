// The minter reaches the server's agent row from the daemon's mint record, so
// agents minted before the server recorded `minted_by` itself are covered too.
import assert from 'node:assert/strict'
import test from 'node:test'

import { launchMetadataFromRecipe } from '../../agent-launch/index.mjs'
import { launchMetadataDiffPatch, preserveRecordedLaunchMetadata } from './agent-launch-metadata.mjs'

test('a mint recipe naming an agent requester reaches the row as minted_by', () => {
  const meta = launchMetadataFromRecipe({ model: 'fable52', requester: { id: 'fleet:7ccf1794', name: 'idio-mgr-fable-jr', human: false } })
  assert.equal(meta.mintedBy, 'fleet:7ccf1794')
  const patch = launchMetadataDiffPatch({ model: 'fable52' }, { launch_metadata: meta })
  assert.equal(patch.minted_by, 'fleet:7ccf1794')
})

test('a local CLI mint names no fleet requester and records none', () => {
  const meta = launchMetadataFromRecipe({ model: 'opus', requester: { id: 'localhost', human: true } })
  assert.equal(meta.mintedBy, undefined)
  assert.equal(launchMetadataDiffPatch({ model: 'opus' }, { launch_metadata: meta })?.minted_by, undefined)
})

test('a later metadata merge keeps minted_by', () => {
  const merged = preserveRecordedLaunchMetadata({ minted_by: 'fleet:7ccf1794' }, { cwd: '/x' })
  assert.equal(merged.minted_by, 'fleet:7ccf1794')
})
