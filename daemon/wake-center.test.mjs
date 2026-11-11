import assert from 'node:assert/strict'
import test from 'node:test'
import { recordWakeClaudeCenter, resolveWakeClaudeCenter } from './wake-center.mjs'

const facts = {
  launchRecipe: { kind: 'claude', model: 'example', modelSpec: { id: 'claude-example' } },
  processState: { harness: 'claude' }, sessionId: 'native-session', sessionPath: '/example/native-session.jsonl',
}

test('only an explicit account selection changes a native Claude wake', () => {
  assert.equal(resolveWakeClaudeCenter({ facts }), undefined)
  assert.equal(resolveWakeClaudeCenter({ facts, requestedCenter: 'team' }), 'team')
  assert.equal(resolveWakeClaudeCenter({ facts, requestedCenter: 'max' }), 'max')
  for (const requestedCenter of ['', null, 'unknown']) {
    assert.throws(() => resolveWakeClaudeCenter({ facts, requestedCenter }), /must be one of max, team/)
  }
})

test('an already-alive race refuses the account change and does not save it', () => {
  const store = { get: () => assert.fail('no recipe read for an unperformed resume'), updateLaunchRecipe: () => assert.fail('no account saved') }
  for (const result of [{ ok: true, alreadyAlive: true }, { ok: false, resumed: true }, null]) {
    assert.throws(() => recordWakeClaudeCenter({ store, mintId: 'example', center: 'team', result }), /Account selection did not occur/)
  }
  recordWakeClaudeCenter({ store, mintId: 'example', result: { ok: true, alreadyAlive: true } })
})

test('a successful resume saves only the selected account in the current recipe', () => {
  let recorded
  const recipe = { model: 'example', cwd: '/example', unrelated: 'retained' }
  const store = { get: () => ({ launchRecipe: recipe }), updateLaunchRecipe: (id, value) => { recorded = { id, value } } }
  recordWakeClaudeCenter({ store, mintId: 'example', center: 'team', result: { ok: true, resumed: true } })
  assert.deepEqual(recorded, { id: 'example', value: { ...recipe, claudeCenter: 'team' } })
})

test('account selection refuses other harnesses and missing native sessions', () => {
  for (const altered of [
    { ...facts, processState: { harness: 'codex' } },
    { ...facts, sessionId: null },
    { ...facts, sessionPath: null },
    { ...facts, launchRecipe: { kind: 'codex' } },
  ]) assert.throws(() => resolveWakeClaudeCenter({ facts: altered, requestedCenter: 'team' }), /Claude-native/)
})

test('the agents panel is offered the accounts whose tokens are readable, and the one the agent runs on', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { agentAccountChoices } = await import('./wake-center.mjs')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-center-'))
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', '.fleet-oauth-token'), 'max-token')
  let choices = agentAccountChoices({ facts, home })
  assert.equal(choices.current, 'max', 'no selection and no current file runs on max')
  assert.deepEqual(choices.accounts.map(row => [row.name, row.available]), [['max', true], ['team', false]])
  assert.match(choices.accounts[1].reason, /no OAuth token readable/)
  fs.mkdirSync(path.join(home, '.tlda', 'centers', 'team'), { recursive: true })
  fs.writeFileSync(path.join(home, '.tlda', 'centers', 'team', 'oauth-token'), 'team-token')
  choices = agentAccountChoices({ facts: { ...facts, launchRecipe: { ...facts.launchRecipe, claudeCenter: 'team' } }, home })
  assert.equal(choices.current, 'team')
  assert.deepEqual(choices.accounts.map(row => row.available), [true, true])
  const codex = agentAccountChoices({ facts: { ...facts, processState: { harness: 'codex' }, launchRecipe: { kind: 'codex' } }, home })
  assert.deepEqual(codex.accounts, [])
  assert.match(codex.reason, /Claude-native session/)
  fs.rmSync(home, { recursive: true, force: true })
})
