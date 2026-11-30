import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { claudeAccounts, claudeAccountConfigRoots, claudeCenterChoices, claudeLaneAccount, counterpartConfigDirs, readClaudeCenter, resolveClaudeCenterLaunch, resolveMintClaudeCenter, validateClaudeCenter } from './claude-center.mjs'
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
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home }).center, 'max')
})

test('a fresh max-lane launch keeps its tree and gets the max token; with no token file it is untouched', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  const token = readFileSync(path.join(home, '.claude', '.fleet-oauth-token'), 'utf8').trim()
  assert.deepEqual(resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), { center: 'max', agentConfigDir: lane, oauthToken: token })
  rmSync(path.join(home, '.claude', '.fleet-oauth-token'))
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home }), null, 'no max token file: the launch is as before')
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

test('a declared switch default is reread for mints and resumes without pinning the account', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  const accounts = declared(home, { defaultName: { followSwitch: '~/.tlda/centers/current' } })
  for (const center of ['max', 'team', 'max']) {
    writeFileSync(path.join(home, '.tlda', 'centers', 'current'), ` ${center}\n`)
    assert.equal(readClaudeCenter(home, accounts), center)
    assert.deepEqual(resolveMintClaudeCenter({ forPerson: 'fleet:unmapped', accounts, home }), { center, source: 'default' })
    const resumed = resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts, resume: true })
    assert.equal(resumed.center, center)
    assert.equal(resumed.agentConfigDir, lane, 'switching accounts does not move the conversation')
    assert.equal(resumed.oauthToken, `${center}-token-value`)
  }
  assert.deepEqual(accounts.claude.default, { followSwitch: '~/.tlda/centers/current' })
})

test('a fixed declared default ignores switch changes and a missing switch', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  const accounts = declared(home, { defaultName: 'team' })
  const switchFile = path.join(home, '.tlda', 'centers', 'current')
  for (const value of ['max', 'team', 'undeclared', null]) {
    if (value === null) rmSync(switchFile)
    else writeFileSync(switchFile, value)
    assert.equal(readClaudeCenter(home, accounts), 'team')
    assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts, resume: true }).center, 'team')
  }
})

test('a declared switch refuses unknown and empty names with the path, value and declared accounts', t => {
  const { home, lane } = fixture(t)
  const switchFile = path.join(home, '.tlda', 'centers', 'current')
  const accounts = declared(home, { defaultName: { followSwitch: switchFile } })
  for (const value of ['undeclared-seat', 'MAX', '']) {
    writeFileSync(switchFile, `${value}\n`)
    for (const resolve of [
      () => resolveMintClaudeCenter({ accounts, home }),
      () => resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts, resume: true }),
    ]) assert.throws(resolve, error => error.permanent === true
      && error.message.includes(switchFile) && error.message.includes(JSON.stringify(value))
      && /declared accounts: max, team/.test(error.message))
  }
})

test('a missing or unreadable declared switch refuses with the read error and declared accounts', t => {
  const { home } = fixture(t)
  for (const [switchFile, code] of [[path.join(home, 'missing'), 'ENOENT'], [home, 'EISDIR']]) {
    const accounts = declared(home, { defaultName: { followSwitch: switchFile } })
    assert.throws(() => readClaudeCenter(home, accounts), error => error.permanent === true
      && error.message.includes(switchFile) && error.message.includes(code)
      && /declared accounts: max, team/.test(error.message))
  }
})

test('explicit and person-selected accounts still override a declared switch default', t => {
  const { home, lane } = fixture(t, { center: 'max' })
  const accounts = declared(home, { defaultName: { followSwitch: '~/.tlda/centers/current' } })
  accounts.claude.people = { 'fleet:example-person': 'team' }
  assert.deepEqual(resolveMintClaudeCenter({ forPerson: 'fleet:example-person', accounts, home }), { center: 'team', source: 'person' })
  assert.deepEqual(resolveMintClaudeCenter({ requestedCenter: 'max', forPerson: 'fleet:example-person', accounts, home }), { center: 'max', source: 'explicit' })
  assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts, resume: true, center: 'team' }).center, 'team')
})

test('a bad default switch does not block person or explicit selection and account discovery', t => {
  const { home, lane } = fixture(t)
  const switchFile = path.join(home, '.tlda', 'centers', 'current')
  const accounts = declared(home, { defaultName: { followSwitch: switchFile } })
  accounts.claude.people = { 'fleet:example-person': 'team', 'fleet:unknown-person': 'absent' }
  for (const value of ['Team', '', null]) {
    if (value === null) rmSync(switchFile)
    else writeFileSync(switchFile, value)
    assert.deepEqual(resolveMintClaudeCenter({ forPerson: 'fleet:example-person', accounts, home }), { center: 'team', source: 'person' })
    assert.deepEqual(resolveMintClaudeCenter({ requestedCenter: 'max', accounts, home }), { center: 'max', source: 'explicit' })
    for (const resume of [false, true]) {
      assert.equal(resolveClaudeCenterLaunch({ agentConfigDir: lane, home, accounts, center: 'team', resume }).center, 'team')
    }
    assert.equal(validateClaudeCenter('team', { accounts, home }), 'team')
    assert.deepEqual(claudeCenterChoices(home, accounts).map(row => row.name), ['max', 'team'])
    assert.deepEqual(claudeAccountConfigRoots({ accounts, home }), [path.join(home, '.tlda', 'configs'), path.join(home, '.tlda', 'configs-team')])
    assert.deepEqual(counterpartConfigDirs(lane, { accounts, home }), [path.join(home, '.tlda', 'configs-team', 'app')])
    assert.throws(() => resolveMintClaudeCenter({ accounts, home }), /switch .*declared accounts: max, team/)
    assert.throws(() => resolveMintClaudeCenter({ forPerson: 'fleet:unknown-person', accounts, home }), /fleet:unknown-person.*absent.*not declared/)
  }
  rmSync(path.join(home, '.tlda', 'centers', 'team', 'oauth-token'))
  assert.throws(() => resolveMintClaudeCenter({ forPerson: 'fleet:example-person', accounts, home }), /fleet:example-person.*team.*no OAuth token readable/)
})

test('config apply validation and launch config compilation retain the switch declaration', async t => {
  const { readDaemonConfig, withDaemonModelAliases } = await import('./permission-ledger.mjs')
  const { home } = fixture(t, { center: 'max' })
  const file = path.join(home, 'daemon.yaml')
  writeFileSync(file, `accounts:
  claude:
    default: { followSwitch: "~/.tlda/centers/current" }
    values:
      max: { configRoot: "~/.tlda/configs", token: "~/.claude/.fleet-oauth-token" }
      team: { configRoot: "~/.tlda/configs-team", token: "~/.tlda/centers/team/oauth-token" }
regions:
  source: [cwd]
profiles:
  example:
    read: { allow: [source], deny: [] }
    write: { allow: [source], deny: [] }
default: example
`)
  // config apply reads through this validator; launch compilation must carry
  // the declaration, not freeze whichever account the switch names now.
  const parsed = readDaemonConfig(file)
  const launch = withDaemonModelAliases({}, parsed)
  assert.deepEqual(launch.accounts.claude.default, { followSwitch: '~/.tlda/centers/current' })
  assert.equal(readClaudeCenter(home, launch.accounts), 'max')
  writeFileSync(path.join(home, '.tlda', 'centers', 'current'), 'team\n')
  assert.equal(readClaudeCenter(home, launch.accounts), 'team')
})

test('claudeLaneAccount names the account whose config root holds a lane, or null', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'claude-lane-account-'))
  const accounts = { claude: { default: 'max', values: { max: { configRoot: '~/max', token: '~/max.token' }, team: { configRoot: '~/team', token: '~/team.token' } } } }
  assert.equal(claudeLaneAccount(path.join(home, 'team', 'app'), { accounts, home }), 'team')
  assert.equal(claudeLaneAccount(path.join(home, 'max', 'app'), { accounts, home }), 'max')
  assert.equal(claudeLaneAccount(path.join(home, 'elsewhere', 'app'), { accounts, home }), null)
  assert.equal(claudeLaneAccount(undefined, { accounts, home }), null)
  rmSync(home, { recursive: true, force: true })
})
