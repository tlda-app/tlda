import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { counterpartConfigDir, readClaudeCenter, resolveClaudeCenterLaunch } from './claude-center.mjs'
import { buildCmd } from './harness/claude.mjs'

function fixture(t, { center = 'team', teamLane = true, token = 'team-token-value', maxToken = 'max-token-value' } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'claude-center-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const centers = path.join(home, '.tlda', 'centers')
  mkdirSync(path.join(centers, 'team'), { recursive: true })
  if (center != null) writeFileSync(path.join(centers, 'current'), center + '\n')
  if (token != null) writeFileSync(path.join(centers, 'team', 'oauth-token'), token + '\n')
  mkdirSync(path.join(home, '.claude'), { recursive: true })
  if (maxToken != null) writeFileSync(path.join(home, '.claude', '.fleet-oauth-token'), maxToken + '\n')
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

test('a Max conversation resumes on Team without moving its session tree', t => {
  const { home, lane } = fixture(t)
  assert.deepEqual(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true }), {
    center: 'team', agentConfigDir: lane, oauthToken: 'team-token-value',
  })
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

test('a Team conversation resumes on Max without moving its session tree', t => {
  const { home } = fixture(t, { center: 'max' })
  const teamLane = path.join(home, '.tlda', 'configs-team', 'app')
  assert.deepEqual(resolveClaudeCenterLaunch({ agentConfigDir: teamLane, home, resume: true }), {
    center: 'max', agentConfigDir: teamLane, oauthToken: 'max-token-value',
  })
})

test('a resume refuses a missing selected token instead of using the old account', t => {
  const { home } = fixture(t, { center: 'max', maxToken: null })
  const teamLane = path.join(home, '.tlda', 'configs-team', 'app')
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: teamLane, home, resume: true }), /max.*\.fleet-oauth-token/)
})

test('an explicit Team resume overrides global Max without moving the session or selector', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  assert.deepEqual(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true, center: 'team' }), {
    center: 'team', agentConfigDir: lane, oauthToken: 'team-token-value',
  })
  assert.equal(readClaudeCenter(home), 'max')
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true }).center, 'max')
})

test('an explicit Max resume overrides global Team while retaining a Team session tree', t => {
  const { home } = fixture(t)
  const lane = path.join(home, '.tlda', 'configs-team', 'app')
  assert.deepEqual(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true, center: 'max' }), {
    center: 'max', agentConfigDir: lane, oauthToken: 'max-token-value',
  })
  assert.equal(readClaudeCenter(home), 'team')
})

test('an explicit center refuses invalid selections, unsupported lanes and missing credentials', t => {
  const { home, lane } = fixture(t, { center: 'max', token: null })
  for (const center of ['', null, 'other']) {
    assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true, center }), /must be max or team/)
  }
  assert.throws(() => resolveClaudeCenterLaunch({ home, resume: true, center: 'team' }), /configured Claude lane/)
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: path.join(home, 'elsewhere'), home, resume: true, center: 'team' }), /configured Claude lane/)
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true, center: 'team' }), error => error.permanent && /oauth-token/.test(error.message))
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
