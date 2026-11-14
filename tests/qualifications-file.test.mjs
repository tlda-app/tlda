import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { FleetStore } from '../server/lib/fleet-store.mjs'

// The server's rule sources, in order: TLDA_QUALIFICATIONS_FILE; the synced
// dot-claude project's surface-manifest.yml gates.rules; ~/.claude/
// qualifications.json; none (0 rules, fail open). These start the real server.
const CONFIG_DIR = process.env.TLDA_CONFIG_DIR || join(homedir(), '.config', 'tlda')

async function startServer(t, setup) {
  const dir = mkdtempSync(join(tmpdir(), 'qualifications-source-'))
  const home = join(dir, 'home')
  const projects = join(dir, 'projects')
  mkdirSync(join(home, '.claude'), { recursive: true })
  mkdirSync(join(projects, 'dot-claude', 'source'), { recursive: true })
  const paths = {
    dir,
    homeFile: join(home, '.claude', 'qualifications.json'),
    manifest: join(projects, 'dot-claude', 'source', 'surface-manifest.yml'),
  }
  const override = setup(paths)
  const db = join(dir, 'fleet.db')
  const store = new FleetStore(db, { taskDoc: false })
  await store.upsertAgent({ id: 'probe-qual', friendly_name: 'probe-qual', labels: [], registered_at: new Date().toISOString() })
  store.close()
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const env = { ...process.env, HOME: home, TLDA_CONFIG_DIR: CONFIG_DIR, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: projects,
    TLDA_FLEET_DB: db, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1' }
  delete env.TLDA_QUALIFICATIONS_FILE
  if (override) env.TLDA_QUALIFICATIONS_FILE = override
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      const escalate = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(escalate)
    }
    // Only once the server has exited: it writes under `dir` while running.
    rmSync(dir, { recursive: true, force: true })
  })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode !== null || Date.now() >= deadline) throw new Error(`Server failed to start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const check = async (tool, extra = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/education/check/probe-qual?${new URLSearchParams({ tool, content: 'hi', ...extra })}`)
    assert.equal(res.status, 200)
    return res.json()
  }
  const qualLog = () => output.split('\n').filter(line => line.startsWith('[qualification]')).join('\n')
  return { ...paths, qualLog, output: () => output, check }
}

const STALE_HOME = JSON.stringify({ rules: [{ tool: 'tlda/report', requires: ['verification-before-completion'] }] })
const writeStale = file => {
  writeFileSync(file, STALE_HOME)
  const t = Date.now() / 1000 - 6 * 86400
  utimesSync(file, t, t)
}

test('without an override, the dot-claude manifest gates.rules load and override a stale home file', async t => {
  const server = await startServer(t, ({ homeFile, manifest }) => {
    writeStale(homeFile)
    writeFileSync(manifest, 'version: 1\ngates:\n  rules:\n    - tool: tlda/chat\n      requires: [talking-to-people]\n    - edit: "*.qmd"\n      surfaces: [class]\n      requires: [class-writer]\n')
  })
  assert.match(server.qualLog(), new RegExp(`loaded 2 rules from ${server.manifest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'))
  assert.deepEqual((await server.check('tlda/chat')).skills, ['talking-to-people'])
  assert.deepEqual(await server.check('tlda/report'), {})
})

test('a manifest with no gates.rules falls through to the home file instead of blocking', async t => {
  const server = await startServer(t, ({ homeFile, manifest }) => {
    writeStale(homeFile)
    writeFileSync(manifest, 'version: 1\nsurfaces: {}\n')
  })
  assert.match(server.qualLog(), /loaded 1 rules from .*\.claude\/qualifications\.json \(skipped: .*surface-manifest\.yml has no rules array\)/, server.qualLog())
  assert.deepEqual((await server.check('tlda/report')).skills, ['verification-before-completion'], server.qualLog())
  assert.deepEqual(await server.check('tlda/chat'), {})
})

test('with no source at all, 0 rules load and the gate fails open', async t => {
  const server = await startServer(t, () => {})
  assert.match(server.qualLog(), /no rules source \(.*surface-manifest\.yml absent; .*qualifications\.json absent\); loaded 0 rules — the skill gate fails open/)
  assert.deepEqual(await server.check('tlda/chat'), {})
  assert.deepEqual(await server.check('tlda/report'), {})
})

test('TLDA_QUALIFICATIONS_FILE is read first, ahead of the manifest', async t => {
  let file
  const server = await startServer(t, ({ dir, manifest }) => {
    writeFileSync(manifest, 'version: 1\ngates:\n  rules:\n    - tool: tlda/report\n      requires: [verification-before-completion]\n')
    file = join(dir, 'qualifications.json')
    writeFileSync(file, JSON.stringify({ rules: [{ tool: 'tlda/chat', requires: ['talking-to-people'] }] }))
    return file
  })
  assert.ok(server.qualLog().includes(`loaded 1 rules from ${file}`), server.qualLog())
  assert.deepEqual((await server.check('tlda/chat')).skills, ['talking-to-people'])
  assert.deepEqual(await server.check('tlda/report'), {})
})

// Surface-scoped rules: a non-empty `surfaces` list applies only to a caller
// whose surface is known and listed; a rule without one applies to everyone.
const SURFACE_RULES = JSON.stringify({ rules: [
  { edit: '*.qmd', surfaces: ['class'], requires: ['class-writer'] },
  { tool: 'tlda/chat', requires: ['talking-to-people'] },
] })

test('(a) a surfaces:[class] *.qmd rule blocks surface=class only', async t => {
  const server = await startServer(t, ({ dir }) => {
    const file = join(dir, 'qualifications.json')
    writeFileSync(file, SURFACE_RULES)
    return file
  })
  const edit = surface => server.check('Edit', { file: '/work/course/chapters/one.qmd', ...(surface ? { surface } : {}) })
  assert.deepEqual((await edit('class')).skills, ['class-writer'])
  for (const surface of ['app', 'math', 'no-such-surface', null]) {
    assert.deepEqual(await edit(surface), {}, `surface=${surface} must not be held to a class-only rule`)
  }
})

test('(b) tlda/chat, with no surfaces, blocks every surface', async t => {
  const server = await startServer(t, ({ dir }) => {
    const file = join(dir, 'qualifications.json')
    writeFileSync(file, SURFACE_RULES)
    return file
  })
  for (const surface of ['class', 'app', 'math', 'guidance', 'no-such-surface', null]) {
    const owed = await server.check('tlda/chat', surface ? { surface } : {})
    assert.deepEqual(owed.skills, ['talking-to-people'], `surface=${surface}`)
  }
})
