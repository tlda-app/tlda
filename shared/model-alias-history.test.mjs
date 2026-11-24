import test from 'node:test'
import assert from 'node:assert/strict'

import {
  GEMINI_MODELS,
  MODEL_FAMILY_ALIASES,
  RETIRED_MODEL_ALIASES,
  expandModelSelector,
  matchesModelSelector,
  resolveModelAlias,
} from './model-alias-history.mjs'
import { evalExpr, parseFilter } from './fleet-labels.mjs'
import { filteredFleetRosterPage, fleetTableLabelsForAgent } from '../server/lib/fleet-roster-page.mjs'

test('a retired alias resolves to the alias that replaced it', () => {
  assert.equal(resolveModelAlias('muse-meta'), 'muse')
  assert.equal(resolveModelAlias('gemini-4-carbon'), 'carbon')
  assert.equal(resolveModelAlias('gemini-4-argon'), 'argon')
  assert.equal(resolveModelAlias('gemini-4-hydrogen'), 'hydrogen')
  assert.equal(resolveModelAlias('gemini-4-neon'), 'neon')
})

test('a live alias resolves to itself', () => {
  assert.equal(resolveModelAlias('muse'), 'muse')
  assert.equal(resolveModelAlias('opus'), 'opus')
  assert.equal(resolveModelAlias('carbon'), 'carbon')
  assert.equal(resolveModelAlias('argon'), 'argon')
  assert.equal(resolveModelAlias('hydrogen'), 'hydrogen')
  assert.equal(resolveModelAlias('neon'), 'neon')
})

test('unknown strings pass through untouched', () => {
  assert.equal(resolveModelAlias('sonnet-4-5-20250929'), 'sonnet-4-5-20250929')
  assert.equal(resolveModelAlias(''), '')
})

test('nullish input passes through for the caller to handle', () => {
  assert.equal(resolveModelAlias(null), null)
  assert.equal(resolveModelAlias(undefined), undefined)
})

test('every map value is a string (a live alias, not a chain)', () => {
  for (const [retired, current] of Object.entries(RETIRED_MODEL_ALIASES)) {
    assert.equal(typeof current, 'string', retired)
    assert.ok(!Object.hasOwn(RETIRED_MODEL_ALIASES, current), `${retired} chains to ${current}`)
  }
})

test('GEMINI_MODELS and MODEL_FAMILY_ALIASES name the modern Gemini set', () => {
  assert.deepEqual(GEMINI_MODELS, ['carbon', 'argon', 'hydrogen', 'neon'])
  assert.deepEqual(MODEL_FAMILY_ALIASES.gemini, ['carbon', 'argon', 'hydrogen', 'neon'])
})

test('expandModelSelector expands gemini and concrete aliases with retired/raw forms', () => {
  assert.deepEqual(expandModelSelector('gemini'), [
    'gemini',
    'carbon',
    'argon',
    'hydrogen',
    'neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
  ])
  assert.deepEqual(expandModelSelector('GEMINI'), [
    'gemini',
    'carbon',
    'argon',
    'hydrogen',
    'neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
  ])
  assert.deepEqual(expandModelSelector('muse'), ['muse', 'muse-meta'])
  assert.deepEqual(expandModelSelector('carbon'), ['carbon', 'gemini-4-carbon'])
  assert.deepEqual(expandModelSelector(''), [])
  assert.deepEqual(expandModelSelector(null), [])
})

test('matchesModelSelector matches gemini family and concrete/retired aliases strictly', () => {
  for (const recorded of [
    'carbon',
    'argon',
    'hydrogen',
    'gemini',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'neon',
    'gemini-4-neon',
    'CARBON',
    'GEMINI-4-HYDROGEN',
    'NEON',
  ]) {
    assert.equal(matchesModelSelector(recorded, 'gemini'), true, `${recorded} should match gemini`)
    assert.equal(matchesModelSelector(recorded, 'GEMINI'), true, `${recorded} should match GEMINI`)
  }
  for (const nonGemini of ['gemini-flash', 'gemini-3.8-flash', 'opus-agy', 'muse', 'opus', '', null, undefined]) {
    assert.equal(matchesModelSelector(nonGemini, 'gemini'), false, `${String(nonGemini)} must not match gemini`)
  }
  assert.equal(matchesModelSelector('muse-meta', 'muse'), true)
  assert.equal(matchesModelSelector('muse', 'muse'), true)
  assert.equal(matchesModelSelector('gemini-4-carbon', 'carbon'), true)
  assert.equal(matchesModelSelector('carbon', 'carbon'), true)
  assert.equal(matchesModelSelector('argon', 'carbon'), false)
})

test('roster model:gemini filter matches carbon, argon, hydrogen, and neon rows and excludes gemini-flash and opus-agy', () => {
  const mkAgent = (id, model) => ({
    id: `fleet:${id}`,
    friendly_name: id,
    human: false,
    dead: false,
    labels: [],
    metadata: { model },
    runtime_status: { kind: 'ai', status: 'awake' },
  })
  const roster = [
    mkAgent('a-carbon', 'carbon'),
    mkAgent('a-argon', 'argon'),
    mkAgent('a-hydrogen', 'hydrogen'),
    mkAgent('a-neon', 'neon'),
    mkAgent('a-raw-carbon', 'gemini-4-carbon'),
    mkAgent('a-raw-neon', 'gemini-4-neon'),
    mkAgent('a-flash', 'gemini-flash'),
    mkAgent('a-opus-agy', 'opus-agy'),
    mkAgent('a-muse', 'muse'),
  ]
  const ast = parseFilter('model:gemini')
  assert.equal(evalExpr(ast, ['model:carbon']), true)
  assert.equal(evalExpr(ast, ['model:argon']), true)
  assert.equal(evalExpr(ast, ['model:hydrogen']), true)
  assert.equal(evalExpr(ast, ['model:neon']), true)
  assert.equal(evalExpr(ast, ['model:gemini-flash']), false)
  const page = filteredFleetRosterPage(roster, {
    filterAst: ast,
    labelsForRow: fleetTableLabelsForAgent,
  })
  assert.deepEqual(
    page.rows.map(r => r.friendly_name).sort(),
    ['a-argon', 'a-carbon', 'a-hydrogen', 'a-neon', 'a-raw-carbon', 'a-raw-neon'],
  )
})
