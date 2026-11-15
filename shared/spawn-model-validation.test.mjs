import test from 'node:test'
import assert from 'node:assert/strict'

import { formatSpawnModelSummary } from './spawn-model-validation.mjs'

const effort = (values, def) => ({ effort: { default: def, values: Object.fromEntries(values.map(v => [v, {}])) } })

const CATALOG = {
  models: [
    { alias: 'opus', id: 'claude-opus-5-5', kind: 'claude', group: 'claude', level: 1, options: effort(['low', 'medium', 'high'], 'medium') },
    { alias: 'sonnet', id: 'sonnet', kind: 'claude', group: 'claude', level: 2, options: effort(['low', 'medium', 'high'], 'medium') },
    { alias: 'astra', id: 'gpt-6-astra', kind: 'codex', group: 'codex', level: 1, options: effort(['low', 'medium', 'high', 'xhigh', 'max'], 'medium') },
    { alias: 'luna', id: 'gpt-6-luna', kind: 'codex', group: 'codex', level: 2, options: effort(['low', 'medium', 'high', 'max'], 'max') },
  ],
}

test('the summary without options is the alias list it always was', () => {
  assert.equal(formatSpawnModelSummary(CATALOG), [
    'claude: opus -> claude-opus-5-5, sonnet',
    'codex: astra -> gpt-6-astra, luna -> gpt-6-luna',
  ].join('\n'))
})

test('with options, a group whose models agree says its choices and default once', () => {
  const summary = formatSpawnModelSummary(CATALOG, { showOptions: true })
  assert.match(summary, /^claude \[effort low\|medium\|high, default medium\]: opus -> claude-opus-5-5, sonnet$/m)
})

test('with options, models that differ each say their own', () => {
  const summary = formatSpawnModelSummary(CATALOG, { showOptions: true })
  assert.match(summary, /^codex: astra -> gpt-6-astra \[effort low\|medium\|high\|xhigh\|max, default medium\], luna -> gpt-6-luna \[effort low\|medium\|high\|max, default max\]$/m)
})

test('a model with no configured options adds nothing', () => {
  const summary = formatSpawnModelSummary({ models: [{ alias: 'plain', id: 'plain', kind: 'goose' }] }, { showOptions: true })
  assert.equal(summary, 'goose: plain')
})
