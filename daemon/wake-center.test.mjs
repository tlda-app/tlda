import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveWakeClaudeCenter } from './wake-center.mjs'

const facts = {
  launchRecipe: { kind: 'claude', model: 'example', modelSpec: { id: 'claude-example' } },
  processState: { harness: 'claude' }, sessionId: 'native-session', sessionPath: '/example/native-session.jsonl',
}

test('only an explicit account selection changes a native Claude wake', () => {
  assert.equal(resolveWakeClaudeCenter({ facts }), undefined)
  assert.equal(resolveWakeClaudeCenter({ facts, requestedCenter: 'team' }), 'team')
  assert.equal(resolveWakeClaudeCenter({ facts, requestedCenter: 'max' }), 'max')
  for (const requestedCenter of ['', null, 'unknown']) {
    assert.throws(() => resolveWakeClaudeCenter({ facts, requestedCenter }), /must be max or team/)
  }
})

test('account selection refuses other harnesses, missing native sessions and routed providers', () => {
  for (const altered of [
    { ...facts, processState: { harness: 'codex' } },
    { ...facts, sessionId: null },
    { ...facts, sessionPath: null },
    { ...facts, launchRecipe: { kind: 'codex' } },
    { ...facts, launchRecipe: { ...facts.launchRecipe, modelSpec: { id: 'muse-example' } } },
    { ...facts, launchRecipe: { ...facts.launchRecipe, modelSpec: { harnessOptions: { env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } } } } },
  ]) assert.throws(() => resolveWakeClaudeCenter({ facts: altered, requestedCenter: 'team' }), /Claude-native|provider-routed/)
})
