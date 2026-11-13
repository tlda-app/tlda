import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildDaemonConfigYaml,
  confirmJoinedIdentity,
  discoverLocalSessionId,
  forgetJoinedIdentity,
  isMuseSessionId,
  joinAndLaunch,
  readJoinedIdentity,
  recordJoinedIdentity,
  resolveRepoRoot,
  resolveSessionId,
  validateSettings,
} from './join.mjs'

const makeTempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-cloud-join-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('isMuseSessionId accepts UUIDs and cloud session IDs and rejects whitespace or empty strings', () => {
  assert.equal(isMuseSessionId('0197f8c2-3b6a-7000-8000-010203040506'), true)
  assert.equal(isMuseSessionId('session_01ABCdef'), true)
  assert.equal(isMuseSessionId('muse_worker_01'), true)
  assert.equal(isMuseSessionId(''), false)
  assert.equal(isMuseSessionId('has space'), false)
  assert.equal(isMuseSessionId('has\nnewline'), false)
  assert.equal(isMuseSessionId(null), false)
  assert.equal(isMuseSessionId(undefined), false)
  assert.equal(isMuseSessionId('x'.repeat(129)), false)
})

test('discoverLocalSessionId picks the newest session matching the workspace', t => {
  const stateDir = makeTempDir(t)
  const sessionsDir = join(stateDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })

  const olderFile = join(sessionsDir, '01970000-0000-7000-8000-000000000001.json')
  const newerFile = join(sessionsDir, '01970000-0000-7000-8000-000000000002.json')
  const otherWorkspaceFile = join(sessionsDir, '01970000-0000-7000-8000-000000000003.json')

  writeFileSync(olderFile, JSON.stringify({
    session_id: '01970000-0000-7000-8000-000000000001',
    workspace: '/workspace/project-a',
  }))
  writeFileSync(newerFile, JSON.stringify({
    session_id: '01970000-0000-7000-8000-000000000002',
    workspace: '/workspace/project-a',
  }))
  writeFileSync(otherWorkspaceFile, JSON.stringify({
    session_id: '01970000-0000-7000-8000-000000000003',
    workspace: '/workspace/project-b',
  }))

  const baseTime = 1_700_000_000
  utimesSync(olderFile, baseTime, baseTime)
  utimesSync(newerFile, baseTime + 10, baseTime + 10)
  utimesSync(otherWorkspaceFile, baseTime + 20, baseTime + 20)

  assert.equal(
    discoverLocalSessionId(stateDir, '/workspace/project-a'),
    '01970000-0000-7000-8000-000000000002',
  )
  assert.equal(
    discoverLocalSessionId(stateDir, null),
    '01970000-0000-7000-8000-000000000003',
  )
})

test('resolveSessionId prioritizes MUSE_CLOUD_SESSION_ID > MUSE_SESSION_ID > MUSE_SESSION_ID_FILE > state-dir', t => {
  const dir = makeTempDir(t)
  const idFile = join(dir, 'session-id')
  writeFileSync(idFile, 'from-file-uuid\n')
  const sessionsDir = join(dir, 'muse/sessions')
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(join(sessionsDir, 'from-state-uuid.json'), JSON.stringify({ session_id: 'from-state-uuid' }))

  assert.deepEqual(
    resolveSessionId({
      MUSE_CLOUD_SESSION_ID: 'from-cloud-env',
      MUSE_SESSION_ID: 'from-session-env',
      MUSE_SESSION_ID_FILE: idFile,
      XDG_STATE_HOME: dir,
    }),
    { sessionId: 'from-cloud-env', source: 'MUSE_CLOUD_SESSION_ID' }
  )

  assert.deepEqual(
    resolveSessionId({
      MUSE_SESSION_ID: 'from-session-env',
      MUSE_SESSION_ID_FILE: idFile,
      XDG_STATE_HOME: dir,
    }),
    { sessionId: 'from-session-env', source: 'MUSE_SESSION_ID' }
  )

  assert.deepEqual(
    resolveSessionId({
      MUSE_SESSION_ID_FILE: idFile,
      XDG_STATE_HOME: dir,
    }),
    { sessionId: 'from-file-uuid', source: 'MUSE_SESSION_ID_FILE' }
  )

  assert.deepEqual(
    resolveSessionId({
      XDG_STATE_HOME: dir,
    }),
    { sessionId: 'from-state-uuid', source: 'state-dir' }
  )
})

test('validateSettings checks server URL, machine name, and env name', () => {
  const valid = validateSettings({
    MUSE_CLOUD_SESSION_ID: '01970000-0000-7000-8000-000000000099',
    TLDA_FLEET_SERVER: 'https://tlda.example.ts.net/',
    TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
  })
  assert.deepEqual(valid, {
    sessionId: '01970000-0000-7000-8000-000000000099',
    sessionSource: 'MUSE_CLOUD_SESSION_ID',
    server: 'https://tlda.example.ts.net',
    machine: 'muse-cloud-dev',
    envName: 'cloud',
  })

  assert.throws(
    () => validateSettings({ MUSE_CLOUD_SESSION_ID: 'id1', TLDA_CLOUD_MACHINE: 'muse-cloud-dev' }),
    /TLDA_FLEET_SERVER must be set/
  )
  assert.throws(
    () => validateSettings({ MUSE_CLOUD_SESSION_ID: 'id1', TLDA_FLEET_SERVER: 'https://tlda.example.ts.net', TLDA_CLOUD_MACHINE: 'INVALID_UPPER' }),
    /TLDA_CLOUD_MACHINE must be set/
  )
})

test('readJoinedIdentity / recordJoinedIdentity / forgetJoinedIdentity round-trip', t => {
  const configDir = makeTempDir(t)
  const settings = { sessionId: 'sess-123', machine: 'muse-cloud-dev' }

  assert.equal(readJoinedIdentity(configDir, settings), null)
  recordJoinedIdentity(configDir, settings, 'fleet:abcd1234')
  assert.equal(readJoinedIdentity(configDir, settings), 'fleet:abcd1234')
  assert.equal(readJoinedIdentity(configDir, { sessionId: 'other-sess', machine: 'muse-cloud-dev' }), null)
  assert.equal(readJoinedIdentity(configDir, { sessionId: 'sess-123', machine: 'other-machine' }), null)

  forgetJoinedIdentity(configDir)
  assert.equal(readJoinedIdentity(configDir, settings), null)
})

test('confirmJoinedIdentity returns recorded fleetId when server confirms and throws definite error on mismatch or refusal', async () => {
  const settings = {
    sessionId: 'sess-abc',
    machine: 'muse-cloud-dev',
    server: 'https://tlda.example.ts.net',
    envName: 'cloud',
  }
  const noopWait = async () => {}

  const confirmed = await confirmJoinedIdentity(settings, 'fleet:11223344', {
    wait: noopWait,
    register: {
      wsCloudIdentity: async (sessionId, machine) => {
        assert.equal(sessionId, 'sess-abc')
        assert.equal(machine, 'muse-cloud-dev')
        return { fleetId: 'fleet:11223344', joined: true }
      },
    },
  })
  assert.equal(confirmed, 'fleet:11223344')

  await assert.rejects(
    () => confirmJoinedIdentity(settings, 'fleet:11223344', {
      wait: noopWait,
      register: {
        wsCloudIdentity: async () => ({ fleetId: 'fleet:99999999', joined: true }),
      },
    }),
    err => err.definite === true && /server answers fleet:99999999/.test(err.message)
  )

  await assert.rejects(
    () => confirmJoinedIdentity(settings, 'fleet:11223344', {
      wait: noopWait,
      register: {
        wsCloudIdentity: async () => {
          throw Object.assign(new Error('not a configured cloud machine'), { serverRefused: true })
        },
      },
    }),
    err => err.definite === true && /server refuses session/.test(err.message)
  )
})

test('joinAndLaunch performs first-time cloud-identity + mint-shell with kind="muse" and sets MCP env', async t => {
  const dir = makeTempDir(t)
  const fakeRepo = join(dir, 'repo')
  mkdirSync(join(fakeRepo, 'mcp-server'), { recursive: true })
  mkdirSync(join(fakeRepo, 'agent-launch'), { recursive: true })
  writeFileSync(join(fakeRepo, 'mcp-server/index.mjs'), '// stub\n')
  writeFileSync(join(fakeRepo, 'agent-launch/register.mjs'), '// stub\n')

  const configDir = join(dir, 'config')
  const env = {
    HOME: dir,
    TLDA_CONFIG_DIR: configDir,
    TLDA_REPO_ROOT: fakeRepo,
    TLDA_FLEET_SERVER: 'https://tlda.example.ts.net',
    TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
    TLDA_CLOUD_ENV: 'cloud',
    MUSE_CLOUD_SESSION_ID: '01971111-2222-7000-8000-333344445555',
  }

  const calls = []
  let mcpStartedWith = null
  const stderrChunks = []

  await joinAndLaunch({
    env,
    wait: async server => { calls.push(['wait', server]) },
    register: {
      wsCloudIdentity: async (sessionId, machine, opts) => {
        calls.push(['wsCloudIdentity', sessionId, machine, opts.api])
        return { fleetId: 'fleet:deadbeef', joined: false }
      },
      wsMintShell: async payload => {
        calls.push(['wsMintShell', payload])
        return { ok: true }
      },
    },
    startMcp: async info => { mcpStartedWith = info },
    stderr: { write: chunk => stderrChunks.push(chunk) },
  })

  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0], ['wait', 'https://tlda.example.ts.net'])
  assert.deepEqual(calls[1], [
    'wsCloudIdentity',
    '01971111-2222-7000-8000-333344445555',
    'muse-cloud-dev',
    'https://tlda.example.ts.net',
  ])
  assert.equal(calls[2][0], 'wsMintShell')
  assert.deepEqual(calls[2][1], {
    agent_id: 'fleet:deadbeef',
    kind: 'muse',
    machine_id: 'muse-cloud-dev',
    env_name: 'cloud',
    metadata: {
      kind: 'muse',
      cloud_session_id: '01971111-2222-7000-8000-333344445555',
      cloud_machine: 'muse-cloud-dev',
      session_source: 'MUSE_CLOUD_SESSION_ID',
    },
    api: 'https://tlda.example.ts.net',
  })

  assert.equal(env.FLEET_ID, 'fleet:deadbeef')
  assert.equal(env.FLEET_MINT_ID, 'fleet:deadbeef')
  assert.equal(env.FLEET_HARNESS, 'muse')
  assert.equal(env.FLEET_DAEMON_KEY, 'muse-cloud-dev:cloud')
  assert.equal(env.TLDA_MACHINE_ID, 'muse-cloud-dev')
  assert.equal(mcpStartedWith?.fleetId, 'fleet:deadbeef')

  const daemonYaml = readFileSync(join(configDir, 'daemon.yaml'), 'utf8')
  assert.match(daemonYaml, /database: "https:\/\/tlda\.example\.ts\.net"/)
  assert.equal(readJoinedIdentity(configDir, {
    sessionId: '01971111-2222-7000-8000-333344445555',
    machine: 'muse-cloud-dev',
  }), 'fleet:deadbeef')
})

test('joinAndLaunch fast-paths when recorded identity is confirmed by server without re-minting', async t => {
  const dir = makeTempDir(t)
  const fakeRepo = join(dir, 'repo')
  mkdirSync(join(fakeRepo, 'mcp-server'), { recursive: true })
  mkdirSync(join(fakeRepo, 'agent-launch'), { recursive: true })
  writeFileSync(join(fakeRepo, 'mcp-server/index.mjs'), '// stub\n')
  writeFileSync(join(fakeRepo, 'agent-launch/register.mjs'), '// stub\n')

  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  recordJoinedIdentity(
    configDir,
    { sessionId: '01971111-2222-7000-8000-333344445555', machine: 'muse-cloud-dev' },
    'fleet:deadbeef'
  )

  const env = {
    HOME: dir,
    TLDA_CONFIG_DIR: configDir,
    TLDA_REPO_ROOT: fakeRepo,
    TLDA_FLEET_SERVER: 'https://tlda.example.ts.net',
    TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
    MUSE_CLOUD_SESSION_ID: '01971111-2222-7000-8000-333344445555',
  }

  let mintCalled = false
  await joinAndLaunch({
    env,
    wait: async () => {},
    register: {
      wsCloudIdentity: async () => ({ fleetId: 'fleet:deadbeef', joined: true }),
      wsMintShell: async () => { mintCalled = true; return { ok: true } },
    },
    startMcp: async () => {},
    stderr: { write: () => {} },
  })

  assert.equal(mintCalled, false)
  assert.equal(env.FLEET_ID, 'fleet:deadbeef')
})

test('resolveRepoRoot validates TLDA_REPO_ROOT and buildDaemonConfigYaml formats valid YAML', t => {
  const dir = makeTempDir(t)
  assert.throws(
    () => resolveRepoRoot({ TLDA_REPO_ROOT: dir }),
    /does not contain mcp-server\/index\.mjs/
  )
  assert.throws(
    () => resolveRepoRoot({ HOME: dir }, { allowInstalled: false }),
    /Cannot locate tlda checkout/
  )
  const yaml = buildDaemonConfigYaml({
    envName: 'cloud',
    server: 'https://tlda.example.ts.net',
    repoRoot: '/workspace/tlda',
  })
  assert.match(yaml, /default: "cloud"/)
  assert.match(yaml, /runtimeRoot: "\/workspace\/tlda"/)
  assert.match(yaml, /terminalInputAllowed: false/)
})
