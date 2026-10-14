import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { counterpartConfigDir, readClaudeCenter, resolveClaudeCenterLaunch, teamTokenForConfigDir } from './claude-center.mjs'
import { buildCmd } from './harness/claude.mjs'

function fixture(t, { center = 'team', teamLane = true, token = 'team-token-value' } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'claude-center-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const centers = path.join(home, '.tlda', 'centers')
  mkdirSync(path.join(centers, 'team'), { recursive: true })
  if (center != null) writeFileSync(path.join(centers, 'current'), center + '\n')
  if (token != null) writeFileSync(path.join(centers, 'team', 'oauth-token'), token + '\n')
  const lane = path.join(home, '.tlda', 'configs', 'app')
  mkdirSync(path.join(lane, 'claude'), { recursive: true })
  if (teamLane) mkdirSync(path.join(home, '.tlda', 'configs-team', 'app', 'claude'), { recursive: true })
  return { home, lane }
}

test('center defaults to max when no switch file exists', t => {
  const { home, lane } = fixture(t, { center: null })
  assert.equal(readClaudeCenter(home), 'max')
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), null)
})

test('max center leaves the launch untouched', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), null)
})

test('team center maps a fresh lane launch to its team tree and token', t => {
  const { home, lane } = fixture(t)
  const resolved = resolveClaudeCenterLaunch({ agentConfigDir: lane, home })
  assert.equal(resolved.center, 'team')
  assert.equal(resolved.agentConfigDir, path.join(home, '.tlda', 'configs-team', 'app'))
  assert.equal(resolved.oauthToken, 'team-token-value')
})

test('team center never moves a resume: the session tree owns the center', t => {
  const { home, lane } = fixture(t)
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true }), null)
})

test('team center fails loud when the lane has no team tree', t => {
  const { home, lane } = fixture(t, { teamLane: false })
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), /no Team lane/)
})

test('team center fails loud when the team token is missing', t => {
  const { home, lane } = fixture(t, { token: null })
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), /oauth-token/)
})

test('a config dir outside the lane root is not a center launch', t => {
  const { home } = fixture(t)
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: path.join(home, 'elsewhere'), home }), null)
})

test('counterpart mapping swaps the center root in both directions', t => {
  const { home, lane } = fixture(t)
  const teamLane = path.join(home, '.tlda', 'configs-team', 'app')
  assert.equal(counterpartConfigDir(lane), teamLane)
  assert.equal(counterpartConfigDir(teamLane), lane)
  assert.equal(counterpartConfigDir(path.join(home, 'elsewhere')), null)
})

test('team token is offered only for dirs inside the team tree', t => {
  const { home, lane } = fixture(t)
  const teamLane = path.join(home, '.tlda', 'configs-team', 'app')
  assert.equal(teamTokenForConfigDir(teamLane), 'team-token-value')
  assert.equal(teamTokenForConfigDir(lane), null)
})

test('buildCmd inlines a center-selected oauth token for anthropic launches', () => {
  const cmd = buildCmd({
    model: 'claude-opus-4-1', tmuxSession: 'fleet-test', config: {}, fleetId: 'fleet:example',
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'team-token-value' },
  })
  assert.ok(cmd.includes(`CLAUDE_CODE_OAUTH_TOKEN='team-token-value'`))
})

test('buildCmd leaves the shell-provided token alone when no center token is selected', () => {
  const cmd = buildCmd({
    model: 'claude-opus-4-1', tmuxSession: 'fleet-test', config: {}, fleetId: 'fleet:example',
    env: {},
  })
  assert.ok(!cmd.includes('CLAUDE_CODE_OAUTH_TOKEN='))
})
