import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom.mjs'

const execFile = promisify(execFileCallback)
const cli = fileURLToPath(new URL('../cli/tlda.mjs', import.meta.url))
const course = 'export-control'
const instructorId = `${course}:prof`
const recoveryPath = `/api/classroom/courses/${course}/instructor-recovery`
const oldToken = 'local-old-instructor-credential'
const browserSession = 'local-existing-browser-session'

// Local CLI/router/store controls only; no deployed recovery or real identity.
async function withRecovery(fn, { response = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-instructor-export-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: course, title: 'Export control', preferredName: 'Prof' })
  store.registerInstructor({ courseId: course, displayName: 'Prof', universityLogin: 'prof', token: oldToken })
  store.createInstructorBrowserSession({ instructorId, sessionToken: browserSession })
  store.upsertAssignment({ id: 'export-hw', courseId: course, title: 'Homework', dueAt: '2026-11-01T00:00:00Z', solutionsDocKey: 'export-solutions', bookPageFile: 'homework/answers.html' })
  const requests = []
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    requests.push({ method: req.method, url: req.url, body: req.body })
    if (response && req.path === recoveryPath) return response(req, res, next)
    next()
  })
  app.use('/api/classroom', createClassroomRouter({ store }))
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)) })
  const base = `http://127.0.0.1:${server.address().port}`
  fs.writeFileSync(path.join(dir, 'daemon.yaml'), `environments:\n  default: local-export\n  values:\n    local-export:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  const run = async (flags = [], env = {}) => {
    const args = [cli, 'classroom', 'login', '--server', base, '--course', course, ...flags]
    try {
      const result = await execFile(process.execPath, args, {
        timeout: 30000,
        env: { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'local-export', TLDA_TOKEN: 'local-operator-bearer', ...env },
      })
      return { code: 0, ...result }
    } catch (error) {
      return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' }
    }
  }
  const post = (body, bearer = true) => fetch(`${base}${recoveryPath}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer local-operator-bearer' } : {}) },
    body: JSON.stringify(body),
  })
  try { await fn({ dir, store, requests, base, run, post }) }
  finally {
    await new Promise(resolve => server.close(resolve))
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('recovery exports only for explicit boolean opt-in over the existing bearer boundary', async () => {
  await withRecovery(async ({ store, post }) => {
    const refused = await post({ exportInstructorToken: true }, false)
    assert.equal(refused.status, 401)
    assert.ok(store.instructorForToken(oldToken), 'unauthenticated export did not rotate')
    for (const body of [{}, { exportInstructorToken: false }, { exportInstructorToken: 'true' }]) {
      const response = await post(body)
      assert.equal(response.status, 201)
      const result = await response.json()
      assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'handoffUrl', 'instructor'])
      assert.ok(new URL(result.handoffUrl).searchParams.has('handoff'))
    }
    const response = await post({ exportInstructorToken: true })
    assert.equal(response.status, 201)
    const result = await response.json()
    assert.ok(/^[a-f0-9]{64}$/.test(result.instructorToken), 'explicit response has new credential')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.ok(store.instructorForToken(result.instructorToken)?.id === instructorId)
    assert.ok(!result.handoffUrl.includes(result.instructorToken), 'URL does not carry instructor credential')
    assert.ok(store.instructorForToken(browserSession)?.id === instructorId, 'existing browser session survives rotation')
    const redeemed = await fetch(`${new URL(response.url).origin}/api/classroom/courses/${course}/instructor-handoff/redeem`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transferCode: new URL(result.handoffUrl).searchParams.get('handoff') }),
    })
    assert.equal(redeemed.status, 200)
    assert.ok(store.instructorForToken(result.instructorToken)?.id === instructorId, 'handoff redemption preserves exported credential')
  })
})

test('real login CLI privately exports a 0600 credential without printing it and keeps default login unchanged', async () => {
  await withRecovery(async ({ dir, store, requests, base, run }) => {
    const output = path.join(dir, 'instructor.token')
    const result = await run(['--login', 'PROF', '--instructor-token-out', output])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(fs.statSync(output).mode & 0o777, 0o600)
    const credential = fs.readFileSync(output, 'utf8').trim()
    assert.ok(/^[a-f0-9]{64}$/.test(credential), 'file holds new credential')
    assert.ok(!`${result.stdout}${result.stderr}`.includes(credential), 'neither stream prints credential')
    assert.ok(!requests.some(req => req.url.includes(credential)), 'no request URL contains credential')
    assert.ok(store.instructorForToken(oldToken) === null, 'old per-person token was invalidated')
    assert.ok(store.instructorForToken(browserSession)?.id === instructorId, 'existing session survives')
    assert.deepEqual(requests[0].body, { universityLogin: 'prof', exportInstructorToken: true })
    // This is the exact file format consumed unchanged by setup: read, trim,
    // then present as the existing classroom header at the real /me route.
    const membership = await fetch(`${base}/api/classroom/me?course=${course}`, { headers: { 'x-tlda-student-token': credential } })
    assert.equal(membership.status, 200)
    assert.equal((await membership.json()).role, 'instructor')
    const handoff = new URL(result.stdout.match(/http:\/\/\S+/)[0])
    assert.equal(handoff.pathname, '/docs/export-solutions/app/homework/answers.html')
    assert.ok(!handoff.href.includes(credential))
    const ordinary = await run()
    assert.equal(ordinary.code, 0, ordinary.stderr)
    assert.ok(ordinary.stdout.includes('Single use; expires'))
    assert.ok(!ordinary.stdout.includes('credential saved'))
    assert.deepEqual(requests.filter(req => req.url === recoveryPath).at(-1).body, {})
  })
})

test('existing files, directories and symlinks and missing output values refuse BEFORE any recovery request', async () => {
  await withRecovery(async ({ dir, store, requests, run }) => {
    const existing = path.join(dir, 'existing.token')
    fs.writeFileSync(existing, 'retain-this-file')
    const link = path.join(dir, 'existing-link')
    fs.symlinkSync(existing, link)
    const dangling = path.join(dir, 'dangling-link')
    fs.symlinkSync(path.join(dir, 'absent'), dangling)
    for (const target of [existing, dir, link, dangling, path.join(dir, 'missing-parent', 'token')]) {
      const result = await run(['--instructor-token-out', target])
      assert.equal(result.code, 1)
      assert.ok(result.stderr.includes('recovery was not requested'))
    }
    const noValue = await run(['--instructor-token-out'])
    assert.equal(noValue.code, 1)
    assert.ok(noValue.stderr.includes('Missing required value'))
    assert.equal(requests.length, 0, 'preflight failures never reach server')
    assert.ok(store.instructorForToken(oldToken), 'preflight refusals leave credential unchanged')
    assert.equal(fs.readFileSync(existing, 'utf8'), 'retain-this-file')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM instructor_browser_handoffs').get().n, 0)
  })
})

test('failed opt-in handoff creation rolls rotation back and does not expose the attempted credential', async () => {
  await withRecovery(async ({ store, post }) => {
    let attemptedCredential
    store.createInstructorBrowserHandoff = input => {
      attemptedCredential = input.instructorToken
      throw new Error(`local failure containing ${attemptedCredential}`)
    }
    const response = await post({ exportInstructorToken: true })
    assert.equal(response.status, 500)
    const text = await response.text()
    assert.ok(attemptedCredential && !text.includes(attemptedCredential), 'failure response redacts attempted credential')
    assert.ok(store.instructorForToken(oldToken), 'failed export rolls old token back')
    assert.ok(store.instructorForToken(browserSession)?.id === instructorId)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM instructor_browser_handoffs').get().n, 0)
  })
})

test('CLI removes reserved output and suppresses credential-bearing API error bodies', async () => {
  const secret = 'local-error-body-secret-control'
  await withRecovery(async ({ dir, store, run }) => {
    const output = path.join(dir, 'failed.token')
    const result = await run(['--instructor-token-out', output])
    assert.equal(result.code, 1)
    assert.ok(!fs.existsSync(output), 'failed request removes reservation')
    assert.ok(!`${result.stdout}${result.stderr}`.includes(secret), 'error body is not echoed')
    assert.ok(result.stderr.includes('HTTP 503'))
    assert.ok(store.instructorForToken(oldToken), 'refused request rotated nothing')
  }, { response: (_req, res) => res.status(503).json({ error: secret }) })
})

test('CLI rejects an older tokenless recovery response without retaining an empty output', async () => {
  await withRecovery(async ({ dir, store, run }) => {
    const output = path.join(dir, 'older-server.token')
    const result = await run(['--instructor-token-out', output])
    assert.equal(result.code, 1)
    assert.ok(!fs.existsSync(output))
    assert.ok(result.stderr.includes('instructor token may have changed'))
    assert.ok(store.instructorForToken(oldToken) === null, 'recovery actually occurred; CLI reports uncertainty honestly')
  }, { response: (_req, res, next) => {
    const json = res.json.bind(res)
    res.json = body => { delete body.instructorToken; return json(body) }
    next()
  } })
})

test('post-rotation disk failure removes partial file without printing the new credential or retrying', async () => {
  await withRecovery(async ({ dir, store, requests, run }) => {
    const output = path.join(dir, 'write-failed.token')
    const hook = path.join(dir, 'disk-failure.mjs')
    // A local failure control, never installed into an application process.
    fs.writeFileSync(hook, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const original = fs.writeFileSync;
      fs.writeFileSync = (target, data, ...options) => {
        if (typeof target === 'number' && /^[a-f0-9]{64}\\n$/.test(data)) {
          original(target, data.slice(0, 10)); throw new Error(data);
        }
        return original(target, data, ...options);
      }; syncBuiltinESMExports();`)
    const result = await run(['--instructor-token-out', output], { NODE_OPTIONS: `--import=${hook}` })
    assert.equal(result.code, 1)
    assert.ok(!fs.existsSync(output), 'partial file removed')
    assert.ok(!/[a-f0-9]{64}/.test(`${result.stdout}${result.stderr}`), 'no raw credential leaked by write error')
    assert.ok(result.stderr.includes('instructor token may have changed'))
    assert.equal(requests.filter(req => req.url === recoveryPath).length, 1, 'rotation is not retried')
    assert.ok(store.instructorForToken(oldToken) === null)
    assert.ok(store.instructorForToken(browserSession)?.id === instructorId)
  })
})
