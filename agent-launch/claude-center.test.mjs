import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { claudeAccounts, claudeCenterChoices, counterpartConfigDirs, readClaudeCenter, resolveClaudeCenterLaunch } from './claude-center.mjs'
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
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), /has no copy for it/)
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
  assert.deepEqual(counterpartConfigDirs(lane, { home }), [teamLane])
  assert.deepEqual(counterpartConfigDirs(teamLane, { home }), [lane])
  assert.deepEqual(counterpartConfigDirs(path.join(home, 'elsewhere'), { home }), [])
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
    assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true, center }), /must be one of max, team/)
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

// daemon.yaml's `accounts.claude`, in the `{ default, values }` shape.
function declared(home, { defaultName = 'team', extra = {} } = {}) {
  return { claude: { default: defaultName, values: {
    max: { configRoot: '~/.tlda/configs', token: '~/.claude/.fleet-oauth-token' },
    team: { configRoot: '~/.tlda/configs-team', token: '~/.tlda/centers/team/oauth-token' },
    ...extra,
  } } }
}

test('declared accounts replace the switch file and the built-in pair', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  const accounts = declared(home)
  assert.equal(readClaudeCenter(home, accounts), 'team', 'the declared default wins over ~/.tlda/centers/current')
  assert.deepEqual(claudeAccounts({ accounts, home }).values.map(row => [row.name, row.configRoot]), [
    ['max', path.join(home, '.tlda', 'configs')],
    ['team', path.join(home, '.tlda', 'configs-team')],
  ])
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts }).agentConfigDir, path.join(home, '.tlda', 'configs-team', 'app'))
})

test('a third declared account is offered, mapped and refused by its own token', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  mkdirSync(path.join(home, '.tlda', 'configs-ultra', 'app', 'claude'), { recursive: true })
  const accounts = declared(home, { defaultName: 'ultra', extra: { ultra: { configRoot: '~/.tlda/configs-ultra', token: '~/ultra-token' } } })
  assert.deepEqual(claudeCenterChoices(home, accounts).map(row => [row.name, row.available]), [['max', true], ['team', true], ['ultra', false]])
  assert.deepEqual(counterpartConfigDirs(lane, { accounts, home }).sort(), [
    path.join(home, '.tlda', 'configs-team', 'app'), path.join(home, '.tlda', 'configs-ultra', 'app'),
  ].sort())
  assert.throws(() => resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts }), /ultra.*ultra-token/)
  writeFileSync(path.join(home, 'ultra-token'), 'ultra-token-value\n')
  assert.deepEqual(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts }), {
    center: 'ultra', agentConfigDir: path.join(home, '.tlda', 'configs-ultra', 'app'), oauthToken: 'ultra-token-value',
  })
})

test('a malformed accounts declaration is refused with what was wrong', t => {
  const { home } = fixture(t)
  assert.throws(() => claudeAccounts({ home, accounts: { claude: { default: 'max', values: {} } } }), /"values" must map/)
  assert.throws(() => claudeAccounts({ home, accounts: { claude: { default: 'pro', values: { max: { configRoot: '/a', token: '/b' } } } } }), /"default" is "pro", which is not one of max/)
  assert.throws(() => claudeAccounts({ home, accounts: { claude: { default: 'max', values: { max: { configRoot: 'relative', token: '/b' } } } } }), /must be absolute or ~\/ paths/)
})
