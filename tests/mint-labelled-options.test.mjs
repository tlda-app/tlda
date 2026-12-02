// Skip (chat#11015440, #11015457): machine, effort and seat are each a labelled
// `key: value` mint option in one row; typing an option's name unfolds its values.
import assert from 'node:assert/strict'
import test from 'node:test'
import { focusMintOption, mintOptionCandidates, mintOptionLabels, mintOptionSpecs, parseMintInput, splitMintOptions } from '../src/fleet/mint-input.ts'
import { spawnModelsFromCapabilitiesResponse } from '../shared/spawn-model-options.mjs'
import { normalizeSpawnRelayInput } from '../server/lib/spawn-relay-input.mjs'

const effort = { default: 'high', values: { low: {}, medium: {}, high: {} } }
const specs = mintOptionSpecs({ modelOptions: { effort }, machines: ['mini:testing', 'air:testing'], defaultMachine: 'mini:testing', accounts: ['max', 'team', 'dan'], defaultAccount: 'max' })

test('machine, the model\'s options and seat are one labelled row, in that order', () => {
  assert.deepEqual(Object.keys(specs), ['machine', 'effort', 'seat'])
  assert.deepEqual(mintOptionLabels(specs, parseMintInput('tlda kitty opus effort:low').options),
    [{ key: 'machine', value: 'mini:testing', typed: false }, { key: 'effort', value: 'low', typed: true }, { key: 'seat', value: 'max', typed: false }])
  assert.deepEqual(Object.keys(mintOptionSpecs({ modelOptions: { effort }, machines: ['mini:testing'], accounts: [] })), ['effort'],
    'one machine and no accounts: nothing to choose there')
})

test('typing an option name unfolds its values; after the colon only values are offered', () => {
  assert.deepEqual(mintOptionCandidates('', specs), ['machine:', 'effort:', 'seat:'])
  assert.deepEqual(mintOptionCandidates('eff', specs), ['effort:', 'effort:low', 'effort:medium', 'effort:high'])
  assert.deepEqual(mintOptionCandidates('seat:t', specs), ['team'])
})

test('machine and seat route the mint and never reach the daemon as model options', () => {
  const parsed = parseMintInput('tlda kitty opus machine:air:testing effort:high seat:team')
  assert.deepEqual(splitMintOptions(parsed.options), { machine: 'air:testing', seat: 'team', modelOptions: { effort: 'high' } })
  const relayed = normalizeSpawnRelayInput({ type: 'spawn', model: 'opus', effort: 'high', claudeCenter: 'team', machine: 'air:testing' })
  assert.equal(relayed.claudeCenter, 'team')
  assert.deepEqual(relayed.modelOptions, { effort: 'high' }, 'the seat is not a model option')
  assert.equal(normalizeSpawnRelayInput({ claudeCenter: '../team' }).claudeCenter, undefined, 'only a plain account name passes')
})

test('clicking an option puts its token last and empty, so its values are offered', () => {
  assert.equal(focusMintOption('tlda kitty opus effort:high seat:max', 'seat', ['doc', 'cat', 'opus']), 'tlda kitty opus effort:high seat:')
  assert.equal(focusMintOption('', 'effort', ['doc', 'cat', 'opus']), 'doc cat opus effort:')
})

test('availability carries the lane\'s Claude accounts and the default one to the panel', () => {
  const reply = { ok: true, machine_id: 'mini', capabilities: { harnesses: { claude: { kind: 'claude', available: true, defaultAccount: 'max', models: [{ alias: 'opus' }],
    accounts: [{ name: 'max', ok: true, usage: { status: 'ok' } }, { name: 'team', ok: false, reason: 'not-authenticated' }] } } } }
  const out = spawnModelsFromCapabilitiesResponse(reply)
  assert.deepEqual(out.claudeAccounts.map(a => [a.name, a.ok]), [['max', true], ['team', false]])
  assert.equal(out.defaultClaudeAccount, 'max')
})

test('a bare word after the model is an option name; accepting its completion replaces the word', async () => {
  const { activeMintToken, applyMintCandidate } = await import('../src/fleet/mint-input.ts')
  assert.deepEqual(activeMintToken('tlda kitty opus eff'), { pos: 4, prefix: 'eff' })
  assert.equal(applyMintCandidate('tlda kitty opus eff', 'effort:'), 'tlda kitty opus effort:')
  assert.equal(applyMintCandidate('tlda kitty opus seat:max eff', 'effort:low'), 'tlda kitty opus seat:max effort:low')
  assert.equal(applyMintCandidate('tlda kitty opus effort:low effort:h', 'high'), 'tlda kitty opus effort:high')
  assert.equal(applyMintCandidate('tlda kitty opus effort:low ', 'seat:team'), 'tlda kitty opus effort:low seat:team')
  assert.deepEqual(activeMintToken('tlda kit'), { pos: 2, prefix: 'kit' })
})
