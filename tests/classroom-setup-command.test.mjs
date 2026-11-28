import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { join } from 'node:path'

function runCli(args, { cwd = process.cwd(), env = {} } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(cwd, 'cli/tlda.mjs'), ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function classroomServer({ withInstructorToken = true, existingRole = 'instructor', existingCourse = 'qtm285', quietWindow = null } = {}) {
  const requests = []
  const projects = new Map()
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : null
      requests.push({
        method: req.method,
        url: req.url,
        body,
        authorization: req.headers.authorization,
        classroomToken: req.headers['x-tlda-student-token'] || null,
      })
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && req.url === '/api/health') {
        // What a current server reports; setup reads it before its first write.
        res.end(JSON.stringify({ ok: true, quietWindow: quietWindow
          ? { active: quietWindow, evaluatedAt: '2026-12-01T15:30:00.000Z', local: 'Tue 10:30 (America/New_York)' }
          : { active: null, evaluatedAt: '2026-12-01T15:30:00.000Z' } }))
      } else if (req.url?.includes('/source-room/files')) {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'source-room snapshot path must not be used by classroom setup' }))
      } else if (req.method === 'POST' && req.url === '/api/projects') {
        projects.set(body.name, body)
        res.statusCode = 201
        res.end(JSON.stringify({ name: body.name, title: body.title, mainFile: body.mainFile, format: body.format }))
      } else if (req.method === 'GET' && req.url?.startsWith('/api/projects/')) {
        const name = decodeURIComponent(req.url.split('/').pop())
        const project = projects.get(name)
        if (!project) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'Project not found' }))
        } else {
          res.end(JSON.stringify({ name: project.name, title: project.title, mainFile: project.mainFile, format: project.format }))
        }
      } else if (req.method === 'GET' && req.url === '/api/classroom/me?course=qtm285') {
        if (req.headers['x-tlda-student-token'] !== 'existing-instructor-token') {
          res.statusCode = 401
          res.end(JSON.stringify({ error: 'Unauthorized' }))
        } else {
          res.end(JSON.stringify({ role: existingRole, courseId: existingCourse, instructorId: 'existing-instructor' }))
        }
      } else if (req.method === 'POST' && req.url === '/api/classroom/courses') {
        // First run mints: the course response carries the per-person token
        // once. A re-run fixture passes withInstructorToken: false and the
        // course arrives tokenless, exactly like the real course-only reply.
        res.end(JSON.stringify(withInstructorToken
          ? { id: body.id, title: body.title, token: 'minted-instructor-token' }
          : { id: body.id, title: body.title }))
      } else if (req.method === 'POST' && req.url === '/api/classroom/courses/qtm285/assignments') {
        res.end(JSON.stringify({ id: body.id, title: body.title, dueAt: body.dueAt, sourceDocKey: body.sourceDocKey, bookPageFile: body.bookPageFile, handoutFilter: body.handoutFilter, solutionFilter: body.solutionFilter, solutionsDocKey: body.solutionsDocKey, solutionsVersion: body.solutionsVersion }))
      } else if (req.method === 'PUT' && req.url === '/api/classroom/assignments/hw1/template') {
        res.end(JSON.stringify({ id: 'hw1', templateDocKey: body.templateDocKey, templateFile: body.templateFile, templateVersion: 'handout-rev' }))
      } else if (req.method === 'POST' && req.url === '/api/classroom/courses/qtm285/instructor-handoff') {
        // The browser login: the CLI spends the minted token (same run, in
        // memory) and the server answers with the opaque code URL only.
        res.statusCode = 201
        res.end(JSON.stringify({ handoffUrl: 'https://class.example/docs/hw1-solutions/app/hw1-solution.html?course=qtm285&handoff=opaque-code', expiresAt: new Date(Date.now() + 600000).toISOString() }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: `unexpected ${req.method} ${req.url}` }))
      }
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      requests,
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise(done => server.close(done)),
    }))
  })
}

test('classroom setup help documents the required instructor procedure', async () => {
  const result = await runCli(['classroom', 'setup', '--help'])
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /tlda classroom setup --course <id>/)
  assert.match(result.stdout, /--homework-root <dir> --homework <path> --handout-generator <path>/)
  assert.match(result.stdout, /one authoritative homework QMD using the course's own handout generator/)
  assert.match(result.stdout, /ordinary Git checkouts linked through the project-link daemon path/)
  assert.match(result.stdout, /freezes the generated handout/)
  assert.match(result.stdout, /--instructor-preferred-name\s+Required/)
  assert.match(result.stdout, /--instructor-pronouns\s+Optional/)
  assert.match(result.stdout, /--instructor-login\s+Required/)
  assert.match(result.stdout, /--instructor-token-file <path>/)
  assert.match(result.stdout, /No instructor is created and no token is rotated/)
})

// Each case must reach its own refusal. With no quiet window configured nothing
// refuses at the guard, so the token checks below run; RUNTIME_ROOT_REFUSAL
// asserts the retired runtime-root guard never answers instead.
const RUNTIME_ROOT_REFUSAL = /explicit operations require the existing declared managed runtimeRoot/
for (const [label, token, existingRole, existingCourse, refusal] of [
  ['empty file', '', 'instructor', 'qtm285', /must contain one nonempty token/],
  ['missing file', null, 'instructor', 'qtm285', /Cannot read instructor token file .*: ENOENT/],
  ['invalid token', 'invalid-instructor-token', 'instructor', 'qtm285', /Unauthorized/],
  ['student token', 'existing-instructor-token', 'student', 'qtm285', /requires its existing instructor credential; resolved role: student/],
  ['other course', 'existing-instructor-token', 'instructor', 'other-course', /requires its existing instructor credential; resolved role: instructor/],
]) {
  test(`existing-course setup refuses ${label} before rendering or project/course mutations`, async () => {
    const fixture = await classroomServer({ withInstructorToken: false, existingRole, existingCourse })
    const root = fs.mkdtempSync(join(os.tmpdir(), 'tlda-existing-refusal-'))
    const tokenFile = join(root, 'instructor.token')
    if (token !== null) fs.writeFileSync(tokenFile, token, { mode: 0o600 })
    const configDir = join(root, 'config')
    fs.mkdirSync(configDir)
    fs.writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: testing\n  values:\n    testing:\n      database: ${fixture.url}\n      store: ${fixture.url}\n      licenseKey: ""\n`)
    try {
      const result = await runCli([
        'classroom', 'setup', '--server', fixture.url, '--token', 'rw-token',
        '--instructor-token-file', tokenFile, '--course', 'qtm285', '--course-title', 'Course',
        '--assignment', 'hw1', '--assignment-title', 'HW', '--due', '2026-11-05T23:59:00-05:00',
        '--homework-root', join(root, 'homework-root'), '--homework', 'homework/hw1.qmd', '--handout-generator', 'bin/make-handout.py',
        '--work-dir', join(root, 'render-must-not-exist'),
      ], { env: { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing' } })
      assert.notEqual(result.code, 0)
      assert.doesNotMatch(result.stdout + result.stderr, RUNTIME_ROOT_REFUSAL)
      assert.match(result.stdout + result.stderr, refusal)
      assert.equal(fs.existsSync(join(root, 'render-must-not-exist')), false)
      assert.ok(fixture.requests.every(req => req.method === 'GET' && ['/api/health', '/api/classroom/me?course=qtm285'].includes(req.url)))
      if (token) assert.equal((result.stdout + result.stderr).includes(token), false)
    } finally {
      await fixture.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('inside a quiet window setup refuses before rendering, classroom records or project writes', async () => {
  const window = { days: ['Tue'], start: '10:00', end: '11:15', timeZone: 'America/New_York' }
  const fixture = await classroomServer({ withInstructorToken: false, quietWindow: window })
  const root = fs.mkdtempSync(join(os.tmpdir(), 'tlda-quiet-window-setup-'))
  const tokenFile = join(root, 'instructor.token')
  fs.writeFileSync(tokenFile, 'existing-instructor-token', { mode: 0o600 })
  const configDir = join(root, 'config')
  fs.mkdirSync(configDir)
  fs.writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: testing\n  values:\n    testing:\n      database: ${fixture.url}\n      store: ${fixture.url}\n      licenseKey: ""\n`)
  try {
    const result = await runCli([
      'classroom', 'setup', '--server', fixture.url, '--token', 'rw-token',
      '--instructor-token-file', tokenFile, '--course', 'qtm285', '--course-title', 'Course',
      '--assignment', 'hw1', '--assignment-title', 'HW', '--due', '2026-11-05T23:59:00-05:00',
      '--homework-root', join(root, 'homework-root'), '--homework', 'homework/hw1.qmd', '--handout-generator', 'bin/make-handout.py',
      '--work-dir', join(root, 'render-must-not-exist'),
    ], { env: { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing' } })
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /tlda classroom setup was refused before anything was changed: server http:\/\/127\.0\.0\.1:\d+ reported, at Tue 10:30 \(America\/New_York\), evaluated 2026-12-01T15:30:00\.000Z, that it is inside the quiet window Tue 10:00-11:15 \(America\/New_York\)/)
    assert.equal(fs.existsSync(join(root, 'render-must-not-exist')), false)
    assert.deepEqual(fixture.requests.map(req => `${req.method} ${req.url}`), ['GET /api/health'], 'only the quiet-window state was read')
  } finally {
    await fixture.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
