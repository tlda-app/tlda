import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'claude-wake-model-'))
process.env.TLDA_CONFIG_DIR = root
process.env.TLDA_ENV = 'testing'
const cwd = join(root, 'source')
const agentConfigDir = join(root, 'class')
const sessionId = '4477355f-52da-4342-9dca-e345fec801db'
const sessionPath = join(agentConfigDir, 'claude/projects/source', `${sessionId}.jsonl`)
mkdirSync(cwd, { recursive: true })
mkdirSync(join(agentConfigDir, 'claude/projects/source'), { recursive: true })
// Command construction needs package metadata for its MCP entry. No code from
// this test package is run: spawnTmux below is the explicit process boundary.
mkdirSync(join(root, 'runtime/mcp-server'), { recursive: true })
writeFileSync(join(root, 'runtime/package.json'), '{"name":"tlda"}')
writeFileSync(join(root, 'runtime/mcp-server/index.mjs'), '')
writeFileSync(sessionPath, '')
writeFileSync(join(cwd, '.tlda-daemon.yaml'), `agentConfigDir: ${agentConfigDir}\n`)
writeFileSync(join(root, 'server.yaml'), '')
writeFileSync(join(root, 'daemon.yaml'), `machineId: mini
environments:
  default: testing
  values:
    testing: { database: 'http://127.0.0.1:9', store: 'http://127.0.0.1:9', licenseKey: '', runtimeRoot: '${root}/runtime' }
regions:
  source: ['cwd']
  machine: ['**']
profiles:
  app-dev:
    read: { allow: [source], deny: [] }
    write: { allow: [source], deny: [] }
  wide:
    read: { allow: [machine], deny: [] }
    write: { allow: [machine], deny: [] }
  narrow:
    read: { allow: [source], deny: [] }
    write: { allow: [], deny: [] }
grants: { localhost: app-dev }
default: app-dev
models:
  default: other
  values:
    opus55:
      id: claude-original
      harness: { kind: claude, required: [], preferences: [], controls: true }
    deepseek:
      id: deepseek-flash[1m]
      cap: wide
      harness:
        kind: claude
        required: []
        preferences: []
        controls: true
        env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' }
      options:
        effort: { default: max, values: { max: {} } }
    other:
      id: another-model
      harness: { kind: codex, required: [], preferences: [], controls: true }
    unavailable:
      id: unavailable
      available: false
      harness: { kind: claude, required: [], preferences: [], controls: true }
    narrow:
      id: narrow-model
      cap: narrow
      harness: { kind: claude, required: [], preferences: [], controls: true }
`)

const { runFleetSpawn } = await import('../cli/tlda.mjs')
const { MintStore } = await import('../daemon/mint-store.mjs')
const { resolveWakeModelOverride, assertWakeModelGrant, validateWakeModelContinuation } = await import('../daemon/wake-model.mjs')
const { withDaemonModelAliases, readDaemonConfigForCwd, createPermissionLedger } = await import('../agent-launch/permission-ledger.mjs')
const { compilePermissionGrant } = await import('../server/lib/permission-grants.mjs')
const { compileWakePermissionProfile } = await import('../daemon/wake-permission-profile.mjs')
const { createDaemonWakeCore } = await import('../daemon/wake-core.mjs')
const { launchMintProcess } = await import('../agent-launch/index.mjs')
const dbPath = join(root, 'daemon-mints.sqlite')
const store = new MintStore(dbPath, { defaultEnvName: 'testing' })
const permissionLedger = createPermissionLedger(join(root, 'fleet-daemon.db'))
const mintId = 'mint-continuation'
const fleetId = 'fleet:continuation'
const config = withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
const recipe = {
  cwd, kind: 'claude', model: 'opus55', config,
  modelSpec: { alias: 'opus55', id: 'claude-original', harness: 'claude' },
  permissionGrant: 'wide', effort: 'medium', modelOptions: { effort: 'medium' },
}
store.ensure(mintId)
for (const [key, value] of Object.entries({ fleet_id: fleetId, friendly_name: 'continuation', env_name: 'testing',
  launch_recipe: recipe, session_id: sessionId, session_path: sessionPath,
  process_state: { harness: 'claude', tmux_session: 'fleet-continuation', cwd, permission_grant: 'wide' },
})) store.setFact(mintId, key, value)
store.markJoined(mintId)
await permissionLedger.set(fleetId, { permissionGrant: 'app-dev', source: 'test' })
const originalRecipe = JSON.stringify(store.get(mintId).launchRecipe)
let launches = 0
let command = null
let alive = false
let wire = null
let lastLaunch = null
let wake

try {
  const cliWake = model => runFleetSpawn(['continuation', ...(model ? ['--model', model] : [])], {
    configDir: root, localAgentLedgerPath: dbPath,
    lifecycleImpl: async (op, params) => { wire = { op, params }; return { ok: true, fleet_id: fleetId, tmux_session: 'fleet-continuation' } },
  })
  // This is the reported command's original failure: the old CLI refuses here
  // instead of reaching the lifecycle boundary with the explicit selection.
  await cliWake('deepseek')
  assert.equal(wire.op, 'wake')
  assert.equal(wire.params.model, 'deepseek')
  assert.equal(wire.params.mint_id, mintId)
  assert.equal('permissionGrant' in wire.params, false)
  const selectedWire = wire.params
  await runFleetSpawn(['continuation', '--center', 'team'], {
    configDir: root, localAgentLedgerPath: dbPath,
    lifecycleImpl: async (op, params) => { wire = { op, params }; return { ok: true, fleet_id: fleetId } },
  })
  assert.equal(wire.op, 'wake')
  assert.equal(wire.params.claudeCenter, 'team')
  assert.equal('model' in wire.params, false)
  for (const center of ['', 'typo']) {
    await assert.rejects(runFleetSpawn(['continuation', '--center', center], { configDir: root }), /must be one of max, team/)
  }
  await cliWake()
  assert.equal('model' in wire.params, false, 'no implicit default model is forwarded')
  assert.equal('claudeCenter' in wire.params, false, 'ordinary wakes keep their existing account selection')
  await cliWake('opus55')
  assert.equal('model' in wire.params, false, 'saved-model assertion still replays the recipe')
  for (const model of ['other', 'unknown', 'unavailable']) {
    wire = null
    await assert.rejects(cliWake(model), /Claude-native|unknown daemon model/)
    assert.equal(wire, null, 'incompatible selectors refuse before the lifecycle call')
  }
  const facts = store.get(mintId)
  const override = resolveWakeModelOverride({ facts, requestedModel: 'deepseek', config })
  const permission = compileWakePermissionProfile({ facts, ledgerGrant: permissionLedger.get(fleetId).permissionGrant,
    loadDaemonLaunchConfig: () => ({}), readDaemonConfigForCwd,
    withDaemonModelAliases, compilePermissionGrant,
  })
  assertWakeModelGrant({ override, ...permission })
  assert.equal(permission.permissionGrant, 'app-dev', 'wider recipe/model grant cannot replace the durable grant')
  assert.throws(() => assertWakeModelGrant({ override, ...permission, permissionGrant: null }), /durable ledger grant/)
  assert.throws(() => assertWakeModelGrant({ override: resolveWakeModelOverride({ facts, requestedModel: 'narrow', config }), ...permission }), /does not permit/)
  for (const altered of [
    { ...facts, sessionId: null }, { ...facts, joinedAt: null }, { ...facts, sessionPath: join(root, 'missing') },
    { ...facts, processState: { harness: 'codex' } },
    { ...facts, processState: { ...facts.processState, session_id: 'different-session' } },
    { ...facts, processState: { ...facts.processState, cwd: root } },
    { ...facts, launchRecipe: { ...recipe, modelSpec: { harness: 'codex' } } },
  ]) assert.throws(() => resolveWakeModelOverride({ facts: altered, requestedModel: 'deepseek', config }), /wake refused/)
  assert.equal(resolveWakeModelOverride({ facts, config }), null)
  assert.equal(resolveWakeModelOverride({ facts, requestedModel: 'opus55', config }), null)
  const validation = { facts, requestedModel: 'deepseek', config, permissionGrant: 'app-dev' }
  const acceptedReplacements = []
  for (const spelling of ['permissionGrant', 'permission_grant']) {
    const wakeParams = { model: 'deepseek', [spelling]: 'wide' }
    // This is the daemon's actual compiler/guard composition, including the
    // original narrower ledger and the target model's all-machine cap.
    try {
      const requested = compileWakePermissionProfile({ facts, wakeParams, ledgerGrant: 'app-dev',
        loadDaemonLaunchConfig: () => ({}), readDaemonConfigForCwd,
        withDaemonModelAliases, compilePermissionGrant,
      })
      assertWakeModelGrant({ ...requested, override, permissionGrant: 'app-dev' })
      acceptedReplacements.push(spelling)
    } catch (error) {
      assert.match(error.message, /model continuation.*durable grant/)
    }
  }
  assert.deepEqual(acceptedReplacements, [], 'neither wire spelling may replace the narrower durable grant')
  for (const spelling of ['permissionGrant', 'permission_grant']) {
    const wakeParams = { model: 'deepseek', [spelling]: 'wide' }
    await assert.rejects(validateWakeModelContinuation({ ...validation, wakeParams,
      processAlive: async () => assert.fail('grant replacement must refuse before runtime probing or recovery'),
    }), /model continuation.*durable grant/)
    const unchanged = compileWakePermissionProfile({ facts,
      wakeParams: { model: 'deepseek', [spelling]: 'app-dev' }, ledgerGrant: 'app-dev',
      loadDaemonLaunchConfig: () => ({}), readDaemonConfigForCwd,
      withDaemonModelAliases, compilePermissionGrant,
    })
    assert.equal(unchanged.permissionGrant, 'app-dev')
    assert.deepEqual(unchanged.permissionSet, permission.permissionSet)
    for (const model of [undefined, 'opus55']) {
      const ordinary = compileWakePermissionProfile({ facts,
        wakeParams: { ...(model ? { model } : {}), [spelling]: 'wide' }, ledgerGrant: 'app-dev',
        loadDaemonLaunchConfig: () => ({}), readDaemonConfigForCwd,
        withDaemonModelAliases, compilePermissionGrant,
      })
      assert.equal(ordinary.permissionGrant, 'wide', 'ordinary permission operations retain their existing semantics')
    }
  }
  await assert.rejects(validateWakeModelContinuation({ ...validation,
    wakeParams: { permissionGrant: 'app-dev', permission_grant: 'wide' },
    processAlive: async () => assert.fail('the second wire spelling must not hide behind the first'),
  }), /model continuation.*durable grant/)
  await assert.rejects(validateWakeModelContinuation({ ...validation, processAlive: async () => true }), /existing runtime is still alive/)
  await validateWakeModelContinuation({ ...validation, processAlive: async () => false })
  await assert.rejects(validateWakeModelContinuation({ ...validation, requestedModel: 'other', processAlive: async () => assert.fail('incompatible selectors must refuse before probing the runtime') }), /Claude-native/)

  // Exercise the existing wake core and real Claude command builder; the only
  // replaced boundary is starting a harness process, which is not authorized
  // before independent review and coordinated runtime delivery.
  wake = createDaemonWakeCore({ store, processAlive: async () => alive,
    resumeSession: async (current, params) => {
      const selected = resolveWakeModelOverride({ facts: current, requestedModel: params.model, config })
      assertWakeModelGrant({ override: selected, ...permission })
      lastLaunch = { ...current.launchRecipe, ...selected, config,
        mintId: current.mintId, fleetId: current.fleetId, name: current.friendlyName,
        resumeId: current.sessionId, requestedKind: current.processState.harness,
        permissionGrant: permission.permissionGrant, permissionSet: permission.permissionSet,
        exactTmuxSession: true, recordPreSpawnSession: async () => {},
        _deps: {
          resolveApi: () => 'https://example.invalid', resolveDnsAlias: async () => null,
          spawnTmux: async (tmuxSession, actualCwd, cmd) => {
            const script = cmd.match(/^source '([^']+)'$/)?.[1]
            assert.ok(script)
            command = readFileSync(script, 'utf8'); rmSync(script)
            assert.equal(actualCwd, cwd); assert.equal(tmuxSession, 'fleet-continuation-mintcont')
            launches += 1; alive = true; return true
          },
        },
      }
      return launchMintProcess(lastLaunch)
    },
  })
  const previousKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'test-provider-key-not-a-credential'
  try {
    const result = await wake({ ...selectedWire, wait_until_complete: false })
    assert.equal(result.fleet_id, fleetId); assert.equal(result.mint_id, mintId)
    assert.equal(result.session_id, sessionId)
    assert.equal(result.permission_grant, 'app-dev')
    assert.deepEqual(lastLaunch.permissionSet, permission.permissionSet)
    assert.equal(result.model, 'deepseek-flash[1m]')
    assert.match(command, new RegExp(`--resume '${sessionId}'`))
    assert.doesNotMatch(command, /--session-id/)
    assert.match(command, /--model 'deepseek-flash\[1m\]'/)
    assert.match(command, /--effort 'max'/)
    assert.match(command, /ANTHROPIC_BASE_URL='https:\/\/api.deepseek.com\/anthropic'/)
    assert.match(command, new RegExp(`CLAUDE_CONFIG_DIR='${agentConfigDir}/claude'`))
    assert.match(command, new RegExp(`FLEET_ID='${fleetId}'`))
    assert.equal(launches, 1)
  } finally {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousKey
  }
  assert.equal(JSON.stringify(store.get(mintId).launchRecipe), originalRecipe, 'the saved recipe must remain unchanged')
  // An account selection must check the effective provider launch after a model
  // override, including a center retained by a later ordinary wake.
  for (const center of ['team', 'max']) {
    await assert.rejects(launchMintProcess({ ...lastLaunch, claudeCenter: center }), /provider-routed model/)
  }
  assert.equal(launches, 1, 'a routed override with an explicit account must never start a process')
  assert.equal(permissionLedger.get(fleetId).permissionGrant, 'app-dev')
  alive = false
  await wake({ mint_id: mintId })
  assert.match(command, /--model 'claude-original'/, 'ordinary later wake retains the saved model')
  assert.equal(launches, 2)
  rmSync(sessionPath)
  await assert.rejects(cliWake('deepseek'), /session .* missing/)
  alive = false
  await assert.rejects(wake({ ...selectedWire, wait_until_complete: false }), /session .* missing/)
  assert.equal(launches, 2, 'a stale session must never launch fresh')
  console.log('Claude explicit wake selection: CLI refusal boundaries, same native resume command, context/grant preservation and saved-recipe replay passed')
} finally {
  store.close(); permissionLedger.close(); rmSync(root, { recursive: true, force: true })
}
