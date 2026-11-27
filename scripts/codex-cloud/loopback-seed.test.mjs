import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// A real loopback preview, started the supported way, seeds its own scratch
// project through its own API and builds it. Nothing here is mocked: the server,
// its fleet store (which seeds its owner as a human at startup), the project
// route and the build are the ones the preview runs. The SPA is not rebuilt; the
// preview serves the checkout's existing dist/, which is what --no-build means.
const ROOT = resolve(import.meta.dirname, '../..')
const DIST = join(ROOT, 'dist/index.html')

const sleep = ms => new Promise(done => setTimeout(done, ms))

async function waitFor(what, probe, { timeoutMs, everyMs = 500 }) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await probe().catch(error => ({ error: error.message }))
    if (last?.done) return last
    await sleep(everyMs)
  }
  throw new Error(`${what}: not reached in ${timeoutMs} ms; last observation ${JSON.stringify(last)}`)
}

test('a loopback preview seeds, builds and serves its own scratch project', {
  skip: existsSync(DIST) ? false : `no built SPA at ${DIST}; the preview runs with --no-build`,
  timeout: 300_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loopback-seed-')))
  const state = join(root, 'state')
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: root, LANG: 'C.UTF-8' }
  const cli = (...args) => [join(ROOT, 'cli/tlda-dev.mjs'), 'serve', ...args, '--loopback', '--state-dir', state]
  const child = spawn(process.execPath, cli('start', '--foreground', '--no-build'), { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })))
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      execFileSync(process.execPath, cli('stop'), { cwd: ROOT, env, stdio: 'ignore' })
      await Promise.race([exited, sleep(30_000)])
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    rmSync(root, { recursive: true, force: true })
  })

  // The launcher reports the outcome of seeding before it prints the address.
  const seeding = await waitFor('seeding outcome', async () => {
    const seeded = output.match(/seeded scratch project: (\S+)/)
    const refused = output.match(/scratch project: \/api\/projects → (HTTP \d+ .*)/)
    const failed = /scratch project not seeded/.test(output)
    if (child.exitCode !== null) return { done: true, exited: child.exitCode }
    return { done: Boolean(seeded || failed), name: seeded?.[1] ?? null, refusal: refused?.[1] ?? null }
  }, { timeoutMs: 180_000 })
  const base = output.match(/(http:\/\/127\.0\.0\.1:\d+)/)?.[1]
  assert.ok(base, `the preview printed no loopback address. Output:\n${output}`)
  assert.ok(seeding.name, [
    `the preview did not seed its scratch project. Refusal: ${seeding.refusal ?? 'none printed'}.`,
    `Live humans in its fleet store: ${JSON.stringify(liveHumans(state))}.`,
    `Launcher output:\n${output}`,
  ].join('\n'))

  const name = seeding.name
  const record = await fetch(`${base}/api/projects/${name}`)
  assert.equal(record.status, 200, `GET /api/projects/${name}: HTTP ${record.status} ${await record.clone().text()}`)
  await waitFor('accepted source head', async () => {
    const response = await fetch(`${base}/api/projects/${name}/source-head`)
    return { done: response.ok, status: response.status, body: (await response.text()).slice(0, 200) }
  }, { timeoutMs: 60_000 })
  await waitFor('successful build', async () => {
    const response = await fetch(`${base}/api/projects/${name}/build/status`)
    const { status, phase, sourceRevision, errors } = await response.json().catch(() => ({}))
    if (['error', 'partial', 'cancelled', 'unresolved'].includes(status)) {
      throw new Error(`build ended ${status} at ${sourceRevision}, phase ${phase}: ${JSON.stringify(errors)}`)
    }
    return { done: status === 'success', status, phase, sourceRevision }
  }, { timeoutMs: 120_000 })
  const page = await waitFor('served page', async () => {
    const response = await fetch(`${base}/docs/${name}/index.html`)
    const text = await response.text()
    return { done: response.ok && text.includes('Second heading'), status: response.status, length: text.length }
  }, { timeoutMs: 60_000 })
  assert.equal(page.status, 200)

  // Stop removes the listener and the disposable state.
  execFileSync(process.execPath, cli('stop'), { cwd: ROOT, env, stdio: 'pipe' })
  const outcome = await Promise.race([exited, sleep(30_000).then(() => ({ timeout: true }))])
  assert.ok(!outcome.timeout, `the foreground launcher did not exit within 30 s of stop. Output:\n${output}`)
  await assert.rejects(fetch(`${base}/api/health`), `${base} still answers after stop`)
  // The lease store outlives its leases (loopback.test.mjs asserts the same):
  // stop releases this preview's lease and leaves an empty store behind.
  const left = existsSync(state) ? readdirSync(state) : []
  assert.deepEqual(left.filter(entry => entry !== 'leases.json'), [], `stop left preview state in ${state}: ${JSON.stringify(left)}`)
  if (left.includes('leases.json')) {
    const { leases } = JSON.parse(readFileSync(join(state, 'leases.json'), 'utf8'))
    assert.deepEqual(leases, [], `stop left leases behind: ${JSON.stringify(leases)}`)
  }
})

function liveHumans(state) {
  try {
    const db = readdirSync(state).map(entry => join(state, entry, 'fleet.db')).find(existsSync)
    if (!db) return `no fleet.db under ${state}`
    return execFileSync('python3', ['-I', '-c',
      'import sqlite3,sys,json;c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True);print(json.dumps(c.execute("select id,friendly_name from agents where human=1 and dead=0").fetchall()))',
      db], { encoding: 'utf8' }).trim()
  } catch (error) {
    return `unreadable: ${error.message}`
  }
}
