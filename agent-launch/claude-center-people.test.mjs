// A new agent bills the account of the person it is minted for. The order is
// an explicit account, then that person's account (accounts.claude.people),
// then the default; a person's account that cannot be used refuses the mint
// instead of landing on the default, which is somebody else's seat.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { claudeAccounts, claudeAccountApplies, resolveClaudeCenterLaunch, resolveMintClaudeCenter } from './claude-center.mjs'
import { mintForPerson } from '../daemon/wake-center.mjs'

function fixture(t, { people, betaToken = 'beta-token' } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'claude-people-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const name of ['alpha', 'beta']) mkdirSync(path.join(home, name, 'app', 'claude'), { recursive: true })
  writeFileSync(path.join(home, 'alpha.token'), 'alpha-token\n')
  if (betaToken != null) writeFileSync(path.join(home, 'beta.token'), `${betaToken}\n`)
  const accounts = {
    claude: {
      default: 'alpha',
      values: {
        alpha: { configRoot: path.join(home, 'alpha'), token: path.join(home, 'alpha.token') },
        beta: { configRoot: path.join(home, 'beta'), token: path.join(home, 'beta.token') },
      },
      ...(people !== undefined ? { people } : {}),
    },
  }
  return { home, accounts, lane: path.join(home, 'alpha', 'app') }
}

test('an explicit account wins over the person, the person over the default', t => {
  const { home, accounts } = fixture(t, { people: { 'fleet:dan': 'beta', 'fleet:skip': 'alpha' } })
  assert.deepEqual(resolveMintClaudeCenter({ requestedCenter: 'alpha', forPerson: 'fleet:dan', accounts, home }), { center: 'alpha', source: 'explicit' })
  assert.deepEqual(resolveMintClaudeCenter({ forPerson: 'fleet:dan', accounts, home }), { center: 'beta', source: 'person' })
  assert.deepEqual(resolveMintClaudeCenter({ forPerson: 'fleet:someone-else', accounts, home }), { center: 'alpha', source: 'default' })
  assert.deepEqual(resolveMintClaudeCenter({ accounts, home }), { center: 'alpha', source: 'default' })
})

test('the person\'s account launches in that account\'s tree with its token', t => {
  const { home, accounts, lane } = fixture(t, { people: { 'fleet:dan': 'beta' } })
  const { center } = resolveMintClaudeCenter({ forPerson: 'fleet:dan', accounts, home })
  const launch = resolveClaudeCenterLaunch({ agentConfigDir: lane, home, center, accounts })
  assert.equal(launch.center, 'beta')
  assert.equal(launch.agentConfigDir, path.join(home, 'beta', 'app'))
  assert.equal(launch.oauthToken, 'beta-token')
})

test('a person mapped to an undeclared account is refused by name, not given the default', t => {
  const { home, accounts } = fixture(t, { people: { 'fleet:dan': 'dan-seat' } })
  assert.throws(
    () => resolveMintClaudeCenter({ forPerson: 'fleet:dan', accounts, home }),
    error => error.permanent === true
      && /fleet:dan/.test(error.message) && /'dan-seat'/.test(error.message)
      && /not declared/.test(error.message) && /refused rather than placed on the default account 'alpha'/.test(error.message),
  )
})

test('a person whose account has no readable token is refused by name, not given the default', t => {
  const { home, accounts } = fixture(t, { people: { 'fleet:dan': 'beta' }, betaToken: null })
  assert.throws(
    () => resolveMintClaudeCenter({ forPerson: 'fleet:dan', accounts, home }),
    error => error.permanent === true
      && /fleet:dan/.test(error.message) && /'beta'/.test(error.message)
      && /beta\.token/.test(error.message) && /refused rather than placed on the default/.test(error.message),
  )
})

test('with no people key every mint gets the default, as before', t => {
  const { home, accounts } = fixture(t)
  assert.deepEqual(claudeAccounts({ accounts, home }).people, {})
  assert.deepEqual(resolveMintClaudeCenter({ forPerson: 'fleet:dan', accounts, home }), { center: 'alpha', source: 'default' })
  // The stage-one accounts (no `accounts:` key at all) have no people either.
  assert.deepEqual(claudeAccounts({ home }).people, {})
})

test('people must map fleet ids to account names', t => {
  const { home, accounts } = fixture(t, { people: ['fleet:dan'] })
  assert.throws(() => claudeAccounts({ accounts, home }), /"people" must map/)
})

test('a recorded account is kept at resume although the default is another', t => {
  const { home, accounts, lane } = fixture(t, { people: { 'fleet:dan': 'beta' } })
  // Wake replays the recipe's claudeCenter as the requested account.
  const resumed = resolveClaudeCenterLaunch({ agentConfigDir: lane, home, resume: true, center: 'beta', accounts })
  assert.deepEqual(resumed, { center: 'beta', agentConfigDir: lane, oauthToken: 'beta-token' })
})

test('the person comes from the mint, or from the minting agent\'s own mint, never from a human requester', () => {
  const recorded = { 'fleet:coordinator': 'fleet:dan' }
  const recordedFor = id => recorded[id] || null
  assert.equal(mintForPerson({ requestedFor: 'fleet:dan', requester: { id: 'fleet:skip', human: true }, recordedFor }), 'fleet:dan')
  assert.equal(mintForPerson({ requester: { id: 'fleet:coordinator', human: false }, recordedFor }), 'fleet:dan', 'a coordinator passes on its person')
  assert.equal(mintForPerson({ requester: { id: 'fleet:other-agent', human: false }, recordedFor }), null)
  assert.equal(mintForPerson({ requester: { id: 'fleet:skip', human: true }, recordedFor }), null, 'a human requester is not read as the person')
  assert.equal(mintForPerson({ recordedFor }), null)
})

test('only a native Claude launch takes an account', () => {
  assert.equal(claudeAccountApplies({ kind: 'claude', model: 'claude-opus-5-5' }), true)
  assert.equal(claudeAccountApplies({ kind: 'codex', model: 'gpt-5' }), false)
  assert.equal(claudeAccountApplies({ kind: 'claude', model: 'muse-large' }), false)
  assert.equal(claudeAccountApplies({ kind: 'claude', model: 'x', harnessOptions: { env: { ANTHROPIC_BASE_URL: 'https://example.test' } } }), false)
})
