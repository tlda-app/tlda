// The availability probe reports the login a launch would use. It checked
// Codex at ~/.codex and Claude in the keychain only, while a launch from a lane
// runs Codex with CODEX_HOME=<lane>/codex and bills a selected Claude account
// through that account's declared token file. They agreed on one machine only
// because both lanes' Codex auth.json were symlinks to ~/.codex/auth.json.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'availability-logins-home-'))
process.env.HOME = home
const { probeSpawnAvailability } = await import('./availability.mjs')
test.after(() => rmSync(home, { recursive: true, force: true }))

const binaries = { claude: '/bin/claude', codex: '/bin/codex', goose: null, muse: null, agy: null }
const run = async (command, args = []) => {
  if (command === 'zsh' && /command -v/.test(args[1] || '')) {
    const name = String(args[1]).replace(/^command -v /, '')
    const found = Object.entries(binaries).find(([key]) => name === key)?.[1]
    return found ? { ok: true, stdout: `${found}\n` } : { ok: false, stdout: '' }
  }
  if (command === 'security') return { ok: true, stdout: '{}' }
  return { ok: false, stdout: '', stderr: '' }
}

function lane() {
  const root = mkdtempSync(join(tmpdir(), 'availability-logins-'))
  const max = join(root, 'configs')
  const team = join(root, 'configs-team')
  const agentConfigDir = join(max, 'app')
  mkdirSync(join(agentConfigDir, 'codex'), { recursive: true })
  writeFileSync(join(agentConfigDir, 'codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'x' } }))
  mkdirSync(join(root, 'tokens'), { recursive: true })
  writeFileSync(join(root, 'tokens', 'max'), 'sk-ant-oat-max\n')
  const accounts = { claude: { default: 'max', values: {
    max: { configRoot: max, token: join(root, 'tokens', 'max') },
    team: { configRoot: team, token: join(root, 'tokens', 'team') },
  } } }
  return { root, config: { agentConfigDir, accounts, permissionProfiles: {} } }
}

test('Codex is checked in the lane\'s CODEX_HOME, which is where a launch reads its login', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // The home directory holds no Codex login; the lane does.
  const result = await probeSpawnAvailability({ env: {}, deps: { config, run } })
  assert.equal(result.harnesses.codex.authenticated.ok, true, JSON.stringify(result.harnesses.codex.authenticated))
  assert.equal(result.harnesses.codex.authenticated.authFile, join(config.agentConfigDir, 'codex', 'auth.json'))
  assert.equal(result.harnesses.codex.available, true)
})

test('each declared Claude account is listed with whether a launch can bill it', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = await probeSpawnAvailability({ env: {}, deps: { config, run } })
  const accounts = result.harnesses.claude.accounts
  assert.deepEqual(accounts?.map(account => [account.name, account.ok]), [['max', true], ['team', false]], JSON.stringify(accounts))
  assert.match(accounts[1].detail, /no OAuth token readable at .*tokens\/team/)
})

test('with no lane, Codex is read where the launch leaves it and no Claude account applies', async () => {
  const result = await probeSpawnAvailability({ env: {}, deps: { config: { permissionProfiles: {} }, run } })
  assert.equal(result.harnesses.codex.authenticated.ok, false)
  assert.match(result.harnesses.codex.authenticated.detail || '', new RegExp(`${home}/\\.codex/auth\\.json`))
  assert.deepEqual(result.harnesses.claude.accounts, [])
})
