import assert from 'node:assert/strict'
import test from 'node:test'

import { withDaemonModelAliases } from './permission-ledger.mjs'
import { listModels, resolveLaunchModelSpec } from './models.mjs'
import { mintSeatOf } from '../daemon/mint-seat-verdict.mjs'

test('aliasOf and extends let defaults move in one line without duplicating specs or breaking pinned versions', () => {
  const daemonConfig = {
    models: {
      default: 'fable',
      values: {
        // Pointer declared BEFORE its target to prove order-independence.
        fable: { aliasOf: 'fable52' },
        fable51: {
          id: 'claude-fable-5-1',
          pinned: true,
          harness: { kind: 'claude', required: ['--dangerously-skip-permissions'] },
          group: 'claude',
          options: { effort: { default: 'medium', values: { low: {}, medium: {}, high: {} } } },
        },
        fable52: {
          extends: 'fable51',
          id: 'claude-fable-5-2',
        },
      },
    },
  }

  const cfg = withDaemonModelAliases({}, daemonConfig)
  const fable = resolveLaunchModelSpec('fable', { config: cfg })
  const fable51 = resolveLaunchModelSpec('fable51', { config: cfg })
  const fable52 = resolveLaunchModelSpec('fable52', { config: cfg })

  assert.equal(fable.id, 'claude-fable-5-2')
  assert.equal(fable.alias, 'fable')
  assert.equal(fable.aliasOf, 'fable52')
  assert.equal(fable.pinned, undefined, 'pointer alias does not inherit pinned: true')
  assert.equal(fable.normalizedOptions.effort, 'medium')
  assert.deepEqual(fable.harnessOptions.required, ['--dangerously-skip-permissions'])

  assert.equal(fable52.id, 'claude-fable-5-2')
  assert.equal(fable52.aliasedBy, 'fable', 'target of an active pointer records aliasedBy for UI dedup')
  assert.equal(fable52.pinned, undefined, 'extends does not copy pinned: true unless declared')

  assert.equal(fable51.id, 'claude-fable-5-1')
  assert.equal(fable51.pinned, true)
  assert.equal(fable51.aliasedBy, undefined)

  // listModels (used by availability.mjs) must also forward aliasOf/aliasedBy/pinned.
  const listed = Object.fromEntries(listModels(cfg).models.map(m => [m.alias, m]))
  assert.equal(listed.fable.aliasOf, 'fable52')
  assert.equal(listed.fable52.aliasedBy, 'fable')
  assert.equal(listed.fable51.pinned, true)
})

test('aliasOf and extends reject missing targets and cycles loudly', () => {
  assert.throws(
    () => withDaemonModelAliases({}, { models: { default: 'fable', values: { fable: { aliasOf: 'missing' } } } }),
    /unknown model "missing"/,
  )
  assert.throws(
    () => withDaemonModelAliases({}, {
      models: {
        default: 'a',
        values: { a: { aliasOf: 'b' }, b: { aliasOf: 'a' } },
      },
    }),
    /cycle: a -> b -> a/,
  )
})

test('mintSeatOf routes non-Gemini agy models (opus-agy) to agy:3p and Gemini models to agy:null', () => {
  assert.deepEqual(
    mintSeatOf({ modelSpec: { harness: 'agy', id: 'claude-opus-5-5', alias: 'opus-agy' } }),
    { harness: 'agy', account: '3p' },
  )
  assert.deepEqual(
    mintSeatOf({ modelSpec: { harness: 'agy', id: 'gemini-4-neon', alias: 'neon' } }),
    { harness: 'agy', account: null },
  )
})
