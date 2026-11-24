import assert from 'node:assert/strict'
import test from 'node:test'

import { formatModelOptionWarnings, normalizeSpawnModelKwargs } from './models.mjs'

// Astra seats run at xhigh or above, but the astra alias defaults to medium, so
// a mint that names no effort got medium silently. The launch now says so.
const EFFORTS = { low: {}, medium: {}, high: {}, xhigh: {}, max: {} }
const CONFIG = {
  modelCatalog: { default: 'sol' },
  modelSpecs: {
    astra: {
      alias: 'astra',
      id: 'gpt-6-astra',
      harness: 'codex',
      options: { effort: { default: 'medium', values: EFFORTS } },
    },
    sol: {
      alias: 'sol',
      id: 'gpt-6.1-sol',
      harness: 'codex',
      options: { effort: { default: 'medium', values: EFFORTS } },
    },
  },
}

function lines(kwargs) {
  const chosen = normalizeSpawnModelKwargs(kwargs, { config: CONFIG })
  return formatModelOptionWarnings(chosen.warnings, { agent: 'seat-1' })
}

test('an astra mint with no effort warns at the default', () => {
  assert.deepEqual(lines({ model: 'astra' }), [
    'warning: seat-1: astra effort=medium — Astra seats run at xhigh or above',
  ])
})

test('astra at medium and high warns', () => {
  assert.deepEqual(lines({ model: 'astra', effort: 'medium' }), [
    'warning: seat-1: astra effort=medium — Astra seats run at xhigh or above',
  ])
  assert.deepEqual(lines({ model: 'astra', effort: 'high' }), [
    'warning: seat-1: astra effort=high — Astra seats run at xhigh or above',
  ])
})

test('astra named by its model id warns the same way', () => {
  assert.deepEqual(lines({ model: 'gpt-6-astra', effort: 'low' }), [
    'warning: seat-1: astra effort=low — Astra seats run at xhigh or above',
  ])
})

// Each no-warning case carries a positive control, so it fails where the
// warning does not exist at all rather than passing on silence.
test('astra at xhigh and max does not warn', () => {
  assert.equal(lines({ model: 'astra', effort: 'high' }).length, 1, 'positive control')
  assert.deepEqual(lines({ model: 'astra', effort: 'xhigh' }), [])
  assert.deepEqual(lines({ model: 'astra', effort: 'max' }), [])
})

test('a non-astra model below xhigh does not warn', () => {
  assert.equal(lines({ model: 'astra', effort: 'low' }).length, 1, 'positive control')
  assert.deepEqual(lines({ model: 'sol' }), [])
  assert.deepEqual(lines({ model: 'sol', effort: 'low' }), [])
})

test('the warning does not change the resolved effort', () => {
  const chosen = normalizeSpawnModelKwargs({ model: 'astra' }, { config: CONFIG })
  assert.equal(chosen.warnings.length, 1, 'positive control')
  assert.equal(chosen.options.effort, 'medium')
  assert.equal(chosen.spec.harnessOptions.effort, 'medium')
})

// The warning covers the Astra family, not the one `astra` alias. The real
// config defines `astra` (gpt-6-astra, default medium) and `astra62`
// (gpt-6.2-astra, default xhigh); both must be judged by the same rule.
const FAMILY_CONFIG = {
  modelCatalog: { default: 'sol' },
  modelSpecs: {
    astra: {
      alias: 'astra',
      id: 'gpt-6-astra',
      harness: 'codex',
      options: { effort: { default: 'medium', values: EFFORTS } },
    },
    astra62: {
      alias: 'astra62',
      id: 'gpt-6.2-astra',
      harness: 'codex',
      options: { effort: { default: 'xhigh', values: EFFORTS } },
    },
    sol: {
      alias: 'sol',
      id: 'gpt-6.1-sol',
      harness: 'codex',
      options: { effort: { default: 'medium', values: EFFORTS } },
    },
  },
}

function familyLines(kwargs, config = FAMILY_CONFIG) {
  const chosen = normalizeSpawnModelKwargs(kwargs, { config })
  return formatModelOptionWarnings(chosen.warnings, { agent: 'seat-1' })
}

test('astra62 with an explicit high warns', () => {
  assert.deepEqual(familyLines({ model: 'astra62', effort: 'high' }), [
    'warning: seat-1: astra62 effort=high — Astra seats run at xhigh or above',
  ])
})

test('astra62 at its default xhigh does not warn', () => {
  assert.equal(familyLines({ model: 'astra62', effort: 'medium' }).length, 1, 'positive control')
  assert.deepEqual(familyLines({ model: 'astra62' }), [])
})

test('a further Astra alias, unnamed in code, warns below xhigh', () => {
  const config = {
    ...FAMILY_CONFIG,
    modelSpecs: {
      ...FAMILY_CONFIG.modelSpecs,
      astra7: {
        alias: 'astra7',
        id: 'gpt-7-astra',
        harness: 'codex',
        options: { effort: { default: 'xhigh', values: EFFORTS } },
      },
    },
  }
  assert.deepEqual(familyLines({ model: 'astra7', effort: 'low' }, config), [
    'warning: seat-1: astra7 effort=low — Astra seats run at xhigh or above',
  ])
  assert.deepEqual(familyLines({ model: 'astra7' }, config), [])
  assert.deepEqual(familyLines({ model: 'sol', effort: 'low' }, config), [])
})
