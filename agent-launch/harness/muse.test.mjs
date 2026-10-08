import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { HARNESS } from '../../shared/harness.ts'
import { buildArgs, buildCmd, capabilities, launchEnvHasApiKey, prepareFleetConfig, resolveLiveSessionIdentity, resolveModelSelection, resumeId } from './muse.mjs'
import { museAdapter, museSessionIdFromPath, museTranscriptPathForSession } from '../../agent-runtime/resolve-transcript.mjs'
import { repoRoot } from '../identity.mjs'
import { playwrightMcpConfigPath } from '../playwright-mcp-browser.mjs'
import { runtimeStateFromProcessList } from '../tmux.mjs'
import { probeSpawnAvailability } from '../availability.mjs'
import { readDaemonConfig, withDaemonModelAliases } from '../permission-ledger.mjs'

const model = 'muse-spark-1.3-contributor'
const base = { model, cwd: '/workspace/project' }

test('the skill gate points to the observed native user-scope catalog', () => {
  assert.equal(HARNESS.muse.skillsDir, '~/.agents/skills')
  assert.equal(HARNESS.muse.educationGate, true)
  assert.equal(HARNESS.muse.requiresClaudeSession, false)
})

test('native headless invocation preserves workspace, prompt, and configured permissions', () => {
  const prompt = 'Read a file with spaces; do not interpret $(this) in a shell.'
  assert.deepEqual(buildArgs({ ...base, headless: true, prompt, harnessOptions: { required: ['--trust-workspace'], preferences: ['--no-foreign-personal-context'] } }), [
    'exec', '--json', '--model', model, '--workspace', base.cwd,
    '--trust-workspace', '--no-foreign-personal-context', prompt,
  ])
  assert.deepEqual(buildArgs(base), ['--model', model, '--workspace', base.cwd])
})

test('the configured fleet TUI launch uses unattended mode without exec-only flags', () => {
  const config = withDaemonModelAliases({}, readDaemonConfig(new URL('./fixtures/daemon-models.yaml', import.meta.url).pathname))
  const { spec } = resolveModelSelection('muse', { config })
  assert.deepEqual(spec.harnessOptions.required, ['--yolo'])
  assert.equal(spec.options.effort.default, 'max')
  assert.ok(Object.hasOwn(spec.options.effort.values, 'max'))
  assert.deepEqual(buildArgs({ ...base, model: spec.id, harnessOptions: spec.harnessOptions }), [
    '--model', model, '--workspace', base.cwd, '--yolo',
  ])
})

test('native resume retains the bare session identity without inventing exec flags', () => {
  const id = '01900000-0000-7000-8000-000000000001'
  assert.equal(resumeId({ sessionId: id }), id)
  assert.equal(resumeId({}), null)
  assert.deepEqual(buildArgs({ ...base, resumeId: id }).slice(-2), ['resume', id])
  assert.throws(() => buildArgs({ ...base, resumeId: id, headless: true }), /no verified resume flag/)
  assert.throws(() => buildArgs({ ...base, freshSessionId: id }), /not the verified TUI flags/)
  assert.deepEqual(buildArgs({ ...base, headless: true, freshSessionId: id }).slice(-2), ['--session-id', id])
})

test('launch accepts deployment API auth but rejects credentials in model configuration', () => {
  const cmd = buildCmd({ ...base, prompt: "don't run `id` or $(id)", env: { OPENROUTER_API_KEY: 'secret-test-value' } })
  assert.ok(!cmd.includes('OPENROUTER_API_KEY'))
  assert.ok(!cmd.includes('unset META_API_KEY'))
  assert.ok(!cmd.includes('secret-test-value'))
  assert.ok(!cmd.includes('--yolo'))
  assert.ok(!cmd.includes('--no-foreign-personal-context'))
  if (!capabilities.fleetReady) {
    assert.throws(() => buildCmd({ ...base, fleetId: 'fleet:example' }), /not yet verified/)
  }
  assert.throws(() => buildCmd({ ...base, harnessOptions: { env: { META_API_KEY: 'secret-test-value' } } }), /deployment environment/)
})

test('model selection uses the existing daemon model schema and enforces harness ownership', () => {
  const config = { modelSpecs: { contributor: { alias: 'contributor', id: model, harness: 'muse', provider: 'meta' } } }
  assert.equal(resolveModelSelection('contributor', { config }).model, model)
  assert.equal(resolveModelSelection('contributor', { config }).provider, 'meta')
  assert.throws(() => resolveModelSelection('missing', { config }), /unknown daemon model/)
  config.modelSpecs.contributor.harness = 'goose'
  assert.throws(() => resolveModelSelection('contributor', { config }), /not "muse"/)
})

test('the generated shell command delivers literal arguments to the executable', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-adapter-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'muse'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({args:process.argv.slice(2),credentialPresent:Boolean(process.env.META_API_KEY)}))\n`, { mode: 0o700 })
  const prompt = "don't expand $(printf EXPANDED) or `printf EXPANDED`"
  const options = { ...base, cwd: '/workspace/with spaces', headless: true, prompt, harnessOptions: { env: { PATH: dir } } }
  const result = JSON.parse(execFileSync('zsh', ['-c', buildCmd(options)], {
    encoding: 'utf8', env: { ...process.env, META_API_KEY: 'stale-provider-key', OPENROUTER_API_KEY: 'test-credential' },
  }))
  assert.deepEqual(result.args, buildArgs(options))
  assert.equal(result.credentialPresent, true)
})

test('fleet MCP configuration isolates identity and references native auth without copying it', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-fleet-config-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'source', 'muse')
  mkdirSync(source, { recursive: true })
  writeFileSync(path.join(source, 'auth.json'), '{"test":"not-a-real-credential"}')
  writeFileSync(path.join(source, 'settings.json'), JSON.stringify({ schema_version: 1, endpoint_transport: { base_url: 'https://example.com' }, model_catalog: [], tui: { theme: 'dark' } }))
  const browsers = path.join(dir, 'browsers')
  const stubBin = path.join(browsers, 'chromium-1234', 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
  mkdirSync(path.dirname(stubBin), { recursive: true })
  writeFileSync(stubBin, '#!/bin/sh\n')
  const env = { XDG_CONFIG_HOME: path.dirname(source), TMPDIR: dir, TLDA_ENV: 'testing', TLDA_MACHINE_ID: 'test-machine', PLAYWRIGHT_BROWSERS_PATH: browsers }
  const a = prepareFleetConfig({ localAgentId: 'local:first', name: 'first', tmuxSession: 'first', env })
  const b = prepareFleetConfig({ localAgentId: 'local:second', name: 'second', tmuxSession: 'second', env })
  assert.notEqual(a.XDG_CONFIG_HOME, b.XDG_CONFIG_HOME)
  const settingsText = readFileSync(path.join(a.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8')
  const settings = JSON.parse(settingsText)
  assert.equal(settings.mcpServers.tlda.env.FLEET_MINT_ID, 'local:first')
  assert.equal(settings.mcpServers.tlda.env.FLEET_HARNESS, 'muse')
  assert.equal(settings.mcpServers.tlda.env.FLEET_DAEMON_KEY, 'test-machine:testing')
  assert.equal(settings.mcpServers.tlda.framing, 'line_delimited_json')
  assert.deepEqual(settings.mcpServers.playwright, { transport: 'stdio', command: process.execPath, args: [path.join(repoRoot(), 'node_modules', '@playwright', 'mcp', 'cli.js'), '--browser', 'chromium', '--isolated', '--no-sandbox', '--executable-path', stubBin, '--config', playwrightMcpConfigPath()] })
  assert.equal(settings.endpoint_transport, undefined)
  assert.equal(settings.model_catalog, undefined)
  assert.equal(settings.tui.theme, 'dark')
  assert.ok(!settingsText.includes('not-a-real-credential'))
  assert.equal(readlinkSync(path.join(a.XDG_CONFIG_HOME, 'muse', 'auth.json')), path.join(source, 'auth.json'))
  if (capabilities.fleetReady) {
    const cmd = buildCmd({ ...base, localAgentId: 'local:first', name: 'first', tmuxSession: 'first', env })
    assert.ok(cmd.includes('mcp__tlda__login'))
    assert.ok(cmd.includes('mcp__tlda__inbox'))
    assert.ok(cmd.includes('local:first'))
    assert.ok(!cmd.includes('not-a-real-credential'))
  }
})

test('fleet MCP configuration withholds the browser from a math grant', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-fleet-math-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'source', 'muse')
  mkdirSync(source, { recursive: true })
  writeFileSync(path.join(source, 'auth.json'), '{"test":"not-a-real-credential"}')
  const env = { XDG_CONFIG_HOME: path.dirname(source), TMPDIR: dir, TLDA_ENV: 'testing' }
  const prepared = prepareFleetConfig({ localAgentId: 'local:math', name: 'math', tmuxSession: 'math', permissionGrant: 'math', env })
  const settings = JSON.parse(readFileSync(path.join(prepared.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8'))
  assert.ok(settings.mcpServers.tlda)
  assert.equal(settings.mcpServers.playwright, undefined)
  const kept = prepareFleetConfig({ localAgentId: 'local:app', name: 'app', tmuxSession: 'app', permissionGrant: 'app-dev', env })
  const keptSettings = JSON.parse(readFileSync(path.join(kept.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8'))
  assert.ok(keptSettings.mcpServers.playwright)
})

test('fleet MCP configuration without an installed browser keeps the channel and omits the executable', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-fleet-no-browser-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'source', 'muse')
  mkdirSync(source, { recursive: true })
  writeFileSync(path.join(source, 'auth.json'), '{"test":"not-a-real-credential"}')
  const emptyBrowsers = path.join(dir, 'empty-browsers')
  mkdirSync(emptyBrowsers, { recursive: true })
  const env = { XDG_CONFIG_HOME: path.dirname(source), TMPDIR: dir, PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers }
  const prepared = prepareFleetConfig({ localAgentId: 'local:nobrowser', env })
  const settings = JSON.parse(readFileSync(path.join(prepared.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8'))
  const args = settings.mcpServers.playwright.args
  assert.ok(args.includes('--browser') && args.includes('chromium'))
  assert.ok(!args.includes('--executable-path'))
})

test('fleet MCP configuration uses deployment API auth without requiring or linking account auth', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-fleet-api-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sourceRoot = path.join(dir, 'source')
  mkdirSync(path.join(sourceRoot, 'muse'), { recursive: true })
  const env = { XDG_CONFIG_HOME: sourceRoot, TMPDIR: dir, META_API_KEY: 'deployment-secret', TLDA_ENV: 'testing' }
  const prepared = prepareFleetConfig({ localAgentId: 'local:api', env })
  assert.equal(prepared.XDG_CONFIG_HOME, path.join(dir, 'tlda-muse-launch', 'local%3Aapi'))
  assert.equal(existsSync(path.join(prepared.XDG_CONFIG_HOME, 'muse', 'auth.json')), false)
  const settingsText = readFileSync(path.join(prepared.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8')
  assert.ok(!settingsText.includes('deployment-secret'))
})

test('runtime detection recognizes Muse binary and its MCP child', () => {
  const result = runtimeStateFromProcessList(['10'], '10 1 zsh\n11 10 /usr/local/bin/muse-bin-1.1.1-R2514.1\n12 11 node /workspace/mcp-server/index.mjs')
  assert.equal(result.runtime, true)
  assert.equal(result.mcp, true)
  assert.equal(runtimeStateFromProcessList(['10'], '10 1 zsh').runtime, false)
})

test('availability checks the model-configured native account root', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-availability-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'muse'))
  const config = { modelSpecs: { muse: { alias: 'muse', id: model, harness: 'muse', harnessOptions: { env: { XDG_CONFIG_HOME: dir } } } } }
  const run = async (_command, args) => args[1] === 'command -v muse' ? { ok: true, stdout: '/example/muse' } : { ok: false, stdout: '' }
  const options = { env: {}, deps: { config, run } }
  assert.equal((await probeSpawnAvailability(options)).harnesses.muse.available, false)
  writeFileSync(path.join(dir, 'muse', 'auth.json'), JSON.stringify({ providers: { meta: { storage: 'test-storage' } } }))
  const result = await probeSpawnAvailability(options)
  assert.equal(result.harnesses.muse.available, true)
  assert.equal(result.harnesses.muse.models[0].id, model)
})

// The identity mapping. A live Muse process holds
// runtime/muse/sessions/<uuid>.json open for writing -- one per session, and
// the FILENAME IS THE SESSION ID. Resolution goes through the shared
// `resolveTranscript`, whose PRIMARY path is exactly "the file this pid holds
// open that the adapter recognises", so these stub tmux/ps and that lookup:
// the held descriptor, not the file's existence, is what identifies a session.
//
// It cannot be the transcript. Measured 2026-09-13 on pid 18206
// (muse-bin-1.1.1-R2514.1), `session.jsonl` is held open ZERO times because
// muse append-closes it, so a PRIMARY match on it could never hit.
const SESSION = '01a098db-fbba-7e22-8cb3-dc38bf5bdbf7'
const RUNTIME_JSON = `/Users/x/.local/share/muse/runtime/muse/sessions/${SESSION}.json`
const SDIR = `/Users/x/.local/share/muse/sessions/2026/09/12/${SESSION}`
const MUSE_ARGS = `/Users/x/.local/bin/muse-bin-1.1.1-R2514.1 --model ${model} --workspace /Users/x/work/tlda --reasoning-effort high --yolo`

function stubExec({ panePids = '4242', ps = null } = {}) {
  return async (command) => {
    if (command === 'tmux') return { stdout: `${panePids}\n` }
    if (command === 'ps') return { stdout: ps ?? `  4242     1 ${MUSE_ARGS}\n` }
    throw new Error(`unexpected command ${command}`)
  }
}

// Stands in for the shared module's open-fd lookup, applying the real muse
// adapter's `isTranscriptPath` to the paths a pid is holding. Passing the
// adapter's own predicate is what keeps this from testing a private copy of
// the rule -- a fixture that hard-coded "ends with .json" would stay green if
// the adapter started matching something else entirely.
function stubOpenFds(paths) {
  return async (_pid, isTranscriptPath) => paths.find(p => isTranscriptPath(p)) || null
}

const LIVE_FDS = [
  `${SDIR}/.session.lock`,
  `${SDIR}/cron.db`,
  `${SDIR}/cli-adeb03c6-fb4b-492c-8e77-1f061f06d021.log`,
  RUNTIME_JSON,
]

test('a live session is identified by the runtime json the process holds, with model and cwd off its argv', async () => {
  const identity = await resolveLiveSessionIdentity({
    tmuxSession: 'fleet-a',
    _deps: {
      execFile: stubExec(),
      findOpenTranscript: stubOpenFds(LIVE_FDS),
      transcriptPath: id => `/Users/x/.local/share/muse/sessions/2026/09/12/${id}/session.jsonl`,
      readFileSync: () => '{"turn":1}\n',
    },
  })
  assert.equal(identity.sessionId, SESSION)
  assert.equal(identity.model, model)
  assert.equal(identity.cwd, '/Users/x/work/tlda')
  // The TRANSCRIPT, not the identity file the adapter bound. Anything tailing
  // this agent's activity reads `jsonlPath`; a null here reads downstream as
  // "this agent did nothing", which is why it is asserted rather than assumed.
  assert.ok(identity.jsonlPath, 'jsonlPath must be present')
  assert.ok(identity.jsonlPath.endsWith('/session.jsonl'), identity.jsonlPath)
  assert.ok(identity.jsonlPath.includes(SESSION), identity.jsonlPath)
  assert.notEqual(identity.jsonlPath, RUNTIME_JSON)
})

// Muse's identity file and transcript are DIFFERENT FILES -- 234 bytes against
// 0.8-7.6 MB on the live panes measured 2026-09-13 -- so a consumer handed the
// identity file instead of the transcript sees an agent that did nothing.
// The date partition is not recoverable from the uuid, hence the scan.
test('the transcript path is derived from the session id by finding its date partition', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'muse-sessions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, '2026', '09', '12', SESSION)
  mkdirSync(dir, { recursive: true })
  mkdirSync(path.join(root, '2026', '09', '13', '01a09965-942a-74f3-be55-28b5a32c5504'), { recursive: true })
  writeFileSync(path.join(dir, 'session.jsonl'), '{"turn":1}\n')

  assert.equal(museTranscriptPathForSession(SESSION, { root }), path.join(dir, 'session.jsonl'))
  assert.equal(museTranscriptPathForSession('01a09965-942a-74f3-be55-28b5a32c5504', { root }),
    path.join(root, '2026', '09', '13', '01a09965-942a-74f3-be55-28b5a32c5504', 'session.jsonl'),
    'a second session in a different day partition resolves to its own transcript')
  assert.equal(museTranscriptPathForSession('01a00000-0000-7000-8000-000000000000', { root }), null,
    'an unknown session is null rather than somebody else transcript')
  assert.equal(museTranscriptPathForSession(null, { root }), null)
})

test('a session that has not written its first turn still has a transcript path', t => {
  // Path derivation only: the directory names the transcript whether or not
  // the first turn is written. Identity resolution is stricter — see below.
  const root = mkdtempSync(path.join(tmpdir(), 'muse-sessions-empty-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, '2026', '09', '13', SESSION)
  mkdirSync(dir, { recursive: true })
  assert.equal(museTranscriptPathForSession(SESSION, { root }), path.join(dir, 'session.jsonl'))
})

test('a held runtime json with no transcript record is not an observed identity', async () => {
  // The runtime json is held before the first turn is written, so resolving
  // on it alone joins mints whose worker never produced a turn. Observed
  // means a record in session.jsonl, not the held file.
  for (const transcript of ['', '\n', 'not json\n']) {
    const identity = await resolveLiveSessionIdentity({
      tmuxSession: 'fleet-a',
      _deps: {
        execFile: stubExec(),
        findOpenTranscript: stubOpenFds(LIVE_FDS),
        transcriptPath: id => `/Users/x/.local/share/muse/sessions/2026/09/12/${id}/session.jsonl`,
        readFileSync: () => transcript,
      },
    })
    assert.equal(identity, null, JSON.stringify(transcript))
  }
  const unreadable = await resolveLiveSessionIdentity({
    tmuxSession: 'fleet-a',
    _deps: {
      execFile: stubExec(),
      findOpenTranscript: stubOpenFds(LIVE_FDS),
      transcriptPath: () => null,
    },
  })
  assert.equal(unreadable, null)
})

test('the muse adapter ignores the transcript and the lock, and takes the runtime json', () => {
  // The discriminating assertion: everything else a live muse pid holds must
  // NOT match, or PRIMARY would bind the wrong file. `session.jsonl` is named
  // explicitly because matching it is the plausible wrong answer.
  assert.equal(museAdapter.isTranscriptPath(RUNTIME_JSON), true)
  for (const other of [`${SDIR}/session.jsonl`, `${SDIR}/.session.lock`, `${SDIR}/cron.db`, `${SDIR}/cli-adeb03c6.log`]) {
    assert.equal(museAdapter.isTranscriptPath(other), false, other)
  }
  assert.equal(museSessionIdFromPath(RUNTIME_JSON), SESSION)
})

test('no held runtime json is no identity, even with the session directory in the open files', async () => {
  // The lock and the log are open and name the directory; only the runtime
  // json is absent. This is the case that must not be answered by reading the
  // directory instead -- `processOwnedOnly` is what keeps the adapter's
  // launch-window fallback from guessing here.
  const identity = await resolveLiveSessionIdentity({
    tmuxSession: 'fleet-a',
    _deps: {
      execFile: stubExec(),
      findOpenTranscript: stubOpenFds([`${SDIR}/.session.lock`, `${SDIR}/cli-adeb03c6.log`, `${SDIR}/session.jsonl`]),
    },
  })
  assert.equal(identity, null)
})

test('an unidentifiable pane resolves to null rather than a guess', async () => {
  const found = { findOpenTranscript: stubOpenFds(LIVE_FDS) }
  assert.equal(await resolveLiveSessionIdentity({}), null, 'no tmux session')
  assert.equal(await resolveLiveSessionIdentity({
    tmuxSession: 'fleet-a',
    _deps: { execFile: stubExec({ ps: '  4242     1 claude --resume abc\n' }), ...found },
  }), null, 'another harness in the pane is not a Muse session')
  assert.equal(await resolveLiveSessionIdentity({
    tmuxSession: 'fleet-a',
    _deps: { execFile: stubExec({ panePids: '4242', ps: `  4242     1 ${MUSE_ARGS}\n  4243  4242 ${MUSE_ARGS}\n` }), ...found },
  }), null, 'two owned runtimes mean the pane is not evidence about which session is this agent')
})

test('availability accepts deployment API authentication without an account auth file', async () => {
  const config = { modelSpecs: { muse: { alias: 'muse', id: model, harness: 'muse' } } }
  const run = async (_command, args) => {
    if (args[1] === 'command -v muse') return { ok: true, stdout: '/example/muse' }
    if (args[1]?.includes('META_API_KEY')) return { ok: true, stdout: 'deployment-secret' }
    return { ok: false, stdout: '' }
  }
  const result = await probeSpawnAvailability({ env: { META_API_KEY: 'deployment-secret' }, deps: { config, run } })
  assert.equal(result.harnesses.muse.available, true)
  assert.equal(result.harnesses.muse.authenticated.source, 'META_API_KEY')
})


const tmp = mkdtempSync(path.join(tmpdir(), 'muse-auth-env-'))
const cfg = mkdtempSync(path.join(tmpdir(), 'muse-auth-cfg-'))
mkdirSync(path.join(cfg, 'muse'), { recursive: true })
writeFileSync(path.join(cfg, 'muse', 'auth.json'), JSON.stringify({ providers: { meta: { storage: 's' } } }))

// The launch environment must agree with the auth decision. These are the two
// arms that disagreed in production: a developer box whose login profile sets
// META_API_KEY while the daemon's own environment does not, and a deployment
// whose daemon environment carries it.
//
// The assertion is on the emitted command rather than on a flag, because the
// defect was that the flag said one thing and the command did another.

test('an account-auth launch unsets the key the login shell would supply', () => {
  const cmd = buildCmd({ ...base, fleetId: 'fleet:a', localAgentId: 'local-a', env: { TMPDIR: tmp, XDG_CONFIG_HOME: cfg } })
  assert.match(cmd, /unset META_API_KEY; /, 'the decision was account auth, so the child must not receive a key')
  assert.match(cmd, /zsh -lc /)
})

test('a deployment launch keeps the key, because that is what the feature is for', () => {
  const cmd = buildCmd({ ...base, fleetId: 'fleet:b', localAgentId: 'local-b', env: { TMPDIR: tmp, XDG_CONFIG_HOME: cfg, META_API_KEY: 'deployment-secret' } })
  assert.doesNotMatch(cmd, /unset META_API_KEY/, 'a daemon-supplied key is the deployment credential and must survive')
  assert.doesNotMatch(cmd, /deployment-secret/, 'and it must never be written into the command line')
})

test('the decision has one implementation, so the two callers cannot disagree', () => {
  assert.equal(launchEnvHasApiKey({ env: {} }), false)
  assert.equal(launchEnvHasApiKey({ env: { META_API_KEY: 'k' } }), true)
  // harnessOptions.env wins the same way prepareFleetConfig reads it
  assert.equal(launchEnvHasApiKey({ env: {}, harnessOptions: { env: { META_API_KEY: 'k' } } }), true)
})
