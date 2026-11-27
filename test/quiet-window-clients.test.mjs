// Clients read the server's quiet-window state before their first write and
// refuse before changing anything; when the state cannot be read they proceed,
// and a later refusal names what they had already changed. The CLI case runs
// the real `tlda` command against a real unified server on loopback, with its
// own configuration directory and no managed runtime.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { namingEarlierChanges, requireServerQuietWindowClear } from '../shared/teaching-guard.mjs'
import { sourceOperationGitOptions } from '../shared/git-http-credentials.mjs'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const ACTIVE = { days: ['Tue'], start: '10:00', end: '11:15', timeZone: 'America/New_York' }
// Every day, all day bar the last minute.
const ALL_DAY = 'quietWindows:\n  timeZone: UTC\n  windows:\n    - { days: [Sun, Mon, Tue, Wed, Thu, Fri, Sat], start: "00:00", end: "23:59" }\n'

test('the pre-check refuses inside a window before anything, and proceeds when the state cannot be read', async () => {
  const logged = []
  const log = line => logged.push(line)
  let reads = 0
  const read = state => async () => { reads++; return state }
  const inside = { active: ACTIVE, evaluatedAt: '2026-12-01T15:30:00.000Z', local: 'Tue 10:30 (America/New_York)' }
  await assert.rejects(requireServerQuietWindowClear('relink', { command: 'tlda project add', target: 'deck', server: 'server http://127.0.0.1:1', readState: read(inside), log }), error =>
    error.status === 423 && error.message === 'tlda project add of deck was refused before anything was changed: server http://127.0.0.1:1 reported, at Tue 10:30 (America/New_York), evaluated 2026-12-01T15:30:00.000Z, that it is inside the quiet window Tue 10:00-11:15 (America/New_York). To run it anyway, pass --quiet-window-override.')
  assert.equal(await requireServerQuietWindowClear('relink', { readState: read({ active: null }), log }), 'clear')
  reads = 0
  assert.equal(await requireServerQuietWindowClear('relink', { override: true, readState: read({ active: ACTIVE }), log }), 'override')
  assert.equal(reads, 0, 'the override does not need the state')
  // A setting that does not load is no windows: logged, never refused.
  const warning = 'quiet windows are off: key quietWindows in /x/server.yaml does not load (bad zone); nothing is refused until it does'
  assert.equal(await requireServerQuietWindowClear('rebuild', { readState: read({ active: null, warning }), log }), 'clear')
  assert.ok(logged.some(line => line.endsWith(warning)), 'the warning is passed on')
  assert.equal(await requireServerQuietWindowClear('rebuild', { readState: read({ error: 'server.yaml is malformed: x' }), log }), 'clear', 'an earlier server\'s error report is not a refusal')
  // An older server reports no state, and an unreachable one cannot be read: proceed.
  assert.equal(await requireServerQuietWindowClear('rebuild', { readState: read(undefined), log }), 'unreported')
  assert.equal(await requireServerQuietWindowClear('rebuild', { readState: async () => { throw new Error('ECONNREFUSED') }, log }), 'unread')
  assert.ok(logged.some(line => /could not be read from the server at \d{4}-[\d-]+T[\d:.]+Z \(ECONNREFUSED\); proceeding, and the server enforces/.test(line)))
})

test('a later quiet-window refusal names what was already changed; other errors pass through', () => {
  const refusal = Object.assign(new Error('relink of deck was refused: it is inside the quiet window Tue 10:00-11:15 (America/New_York) set in quietWindows of /x/server.yaml. Nothing was changed.'), { status: 423 })
  const named = namingEarlierChanges(refusal, ['POST /api/projects', 'POST /api/projects/deck/document-roots'])
  assert.equal(named.message, `Already changed before this refusal: POST /api/projects; POST /api/projects/deck/document-roots. ${refusal.message}`)
  assert.equal(named.status, 423)
  assert.equal(namingEarlierChanges(refusal, []), refusal, 'nothing changed: the refusal stands as it is')
  const other = Object.assign(new Error('Project not found'), { status: 404 })
  assert.equal(namingEarlierChanges(other, ['POST /api/projects']), other)
  const locked = Object.assign(new Error('Slide #s1 is locked; the quiet window of review is over'), { status: 423 })
  assert.equal(namingEarlierChanges(locked, ['POST /api/projects']), locked, 'another 423 is not a quiet-window refusal')
})

test('daemon Git pushes carry the quiet-window override header and no message ID', () => {
  const headers = override => {
    const { env } = sourceOperationGitOptions('http://127.0.0.1:1/git/deck', 'relink', { override, messageId: '42' }, { env: {} })
    return Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env[`GIT_CONFIG_VALUE_${i}`])
  }
  assert.deepEqual(headers(true), ['X-Tlda-Source-Operation: relink', 'X-Tlda-Quiet-Window-Override: true'])
  assert.deepEqual(headers(false), ['X-Tlda-Source-Operation: relink'])
})

async function unusedPort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

test('the real CLI reads the running server\'s quiet window and refuses before its first write', { timeout: 180_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-window-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const config = join(dir, 'config')
  spawnSync('mkdir', ['-p', config])
  writeFileSync(join(config, 'daemon.yaml'), `environments:\n  default: local\n  values:\n    local:\n      database: ${origin}\n      store: ${origin}\n      licenseKey: ""\n`)
  const setServerYaml = extra => writeFileSync(join(config, 'server.yaml'), `tokenGating: false\n${extra}`)
  setServerYaml(ALL_DAY)
  const env = { ...process.env, TLDA_CONFIG_DIR: config, TLDA_ENV: 'local', HOME: dir }
  for (const name of ['TLDA_FLEET_SERVER', 'TLDA_CLOUD_MACHINE', 'TLDA_HOSTED_RECIPIENT', 'TLDA_HOSTED_TOKEN', 'TLDA_TLS_CERT', 'TLDA_TLS_KEY']) delete env[name]
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'), TLDA_FLEET_DB: join(dir, 'fleet.db'),
      TLDA_CLASSROOM_DB: join(dir, 'classroom.db'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1' },
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const exited = new Promise(resolve => child.once('exit', resolve))
  t.after(async () => { if (child.exitCode == null) { child.kill('SIGTERM'); await exited } })
  const deadline = Date.now() + 90_000
  while (!/Unified server running on http:/.test(output)) {
    if (child.exitCode != null || Date.now() > deadline) throw new Error(`server did not start: ${output.slice(-3000)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const health = async () => (await (await fetch(`${origin}/api/health`)).json()).quietWindow
  const cli = (...args) => spawnSync(process.execPath, ['cli/tlda.mjs', ...args], { cwd: REPO, env, encoding: 'utf8', timeout: 15_000 })

  assert.equal((await health()).active.start, '00:00', 'the server reports the window it is inside')
  const refused = cli('build', 'quiet-window-demo')
  assert.equal(refused.status, 1, refused.stdout + refused.stderr)
  assert.match(refused.stderr, new RegExp(`tlda build was refused before anything was changed: server ${origin.replace(/[.]/g, '\\.')} reported, at \\w{3} \\d\\d:\\d\\d \\(UTC\\), evaluated \\d{4}-[\\d-]+T[\\d:.]+Z, that it is inside the quiet window Sun, Mon, Tue, Wed, Thu, Fri, Sat 00:00-23:59 \\(UTC\\)\\. To run it anyway, pass --quiet-window-override\\.`))

  // The override, and a server with no windows, each get past the check to the
  // command's next step, the daemon's rebuild, which fails here for its own
  // reason (no daemon runs) and retries until the run is cut off.
  for (const [label, run] of [
    ['override', () => cli('build', 'quiet-window-demo', '--quiet-window-override')],
    ['no windows', () => { setServerYaml(''); return cli('build', 'quiet-window-demo') }],
  ]) {
    const result = run()
    assert.doesNotMatch(result.stdout + result.stderr, /quiet window/, `${label}: not refused for a quiet window`)
    assert.match(result.stdout + result.stderr, /local daemon project-rebuild failed/, `${label}: the command reached the daemon rebuild`)
  }
  const none = await health()
  assert.equal(none.active, null, 'with no windows the server reports none')
  assert.equal(none.warning, undefined)
  assert.match(none.evaluatedAt, /^\d{4}-[\d-]+T[\d:.]+Z$/)
  // An old flag is refused by name, not left to turn its value into a project name.
  const old = cli('build', '--teaching-message-id', '123')
  assert.equal(old.status, 1)
  assert.match(old.stderr, /--teaching-override was removed|--teaching-message-id was removed; quiet windows take --quiet-window-override, with no message ID/)
  assert.doesNotMatch(old.stdout + old.stderr, /\b123\b.*not found|project 123/i)
})
