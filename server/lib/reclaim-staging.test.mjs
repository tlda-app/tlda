import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

const run = promisify(execFile)
const entry = process.env.TLDA_RECLAIM_TEST_ENTRY || fileURLToPath(new URL('../../bin/reclaim-build-caches.mjs', import.meta.url))

test('staging CLI removes old unowned trees, keeps live process groups, recent trees and other stores', { timeout: 60000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-staging-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tree = path => { const dir = join(root, path); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'input'), 'retained'); return dir }
  const old = tree('rsync-instances/old')
  const held = tree('rsync-instances/held')
  const recent = tree('rsync-instances/recent')
  const incoming = tree('.build-artifacts/project/main/root/build.incoming-ABC123/build')
  const completed = tree('.build-artifacts/project/main/root/completed/output')
  const workspace = tree('project/source')
  const preload = join(root, 'clock.mjs')
  const future = Date.now() + 7 * 3600000
  writeFileSync(preload, `Date.now = () => ${future}\n`)
  utimesSync(join(recent, 'input'), new Date(future), new Date(future))
  const child = spawn(process.execPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
    cwd: held, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  t.after(async () => { child.kill(); await once(child, 'exit') })
  await once(child, 'message')
  let jobs = []
  let work = { active: 0, pending: 0 }
  let healthCalls = 0
  let onHealth = () => {}
  const server = createServer((_req, res) => {
    healthCalls++; onHealth()
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ ok: true, pid: process.pid, root, jobs, buildWork: work }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}`
  const invoke = (...args) => run(process.execPath, ['--import', preload, entry, '--executor-cache', root,
    '--staging', '--executor-url', url, '--server-url', url, '--list', ...args], { timeout: 20000 })

  let result = await invoke()
  assert.match(result.stdout, /held by PID .*process group/)
  assert.match(result.stdout, /\[staging\].*\/old/)
  assert.ok(existsSync(old), 'dry run preserves an eligible tree')

  jobs = [{ project: 'running', workerPid: child.pid }]
  result = await invoke('--apply')
  assert.match(result.stdout, /executor job running/)
  assert.ok(existsSync(old), 'any executor job blocks the sweep')
  jobs = []
  work = { active: 1, pending: 0 }
  result = await invoke('--apply')
  assert.match(result.stdout, /active build\/publication/)
  assert.ok(existsSync(old), 'publication protects staging after the worker exits')

  work = null
  await assert.rejects(invoke('--apply'), /server does not report live build\/publication work/)
  assert.ok(existsSync(old), 'missing ownership evidence cannot authorize deletion')

  work = { active: 0, pending: 0 }
  healthCalls = 0
  onHealth = () => { if (healthCalls > 2) work = { active: 1, pending: 0 } }
  result = await invoke('--apply')
  assert.ok(existsSync(old), 'a publication starting after planning is rechecked before removal')
  onHealth = () => {}
  work = { active: 0, pending: 0 }
  result = await invoke('--apply')
  assert.match(result.stdout, /removed 2 dirs/)
  assert.equal(existsSync(old), false, 'positive control: eligible orphan really removed')
  assert.equal(existsSync(incoming), false, 'abandoned artifact staging removed')
  for (const path of [held, recent, completed, workspace]) assert.ok(existsSync(path), `preserved ${path}`)
})
