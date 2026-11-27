import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'

// A course that shares no tooling with any other, so setup special-cased to one
// course cannot pass here.
const COURSE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/classroom-course')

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

function daemonServer(configDir, envName = 'testing') {
  const calls = []
  const socketPath = daemonLifecycleSocketPath(configDir, envName)
  fs.mkdirSync(dirname(socketPath), { recursive: true })
  fs.rmSync(socketPath, { force: true })
  const server = net.createServer(socket => {
    let raw = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => { raw += chunk })
    socket.on('end', () => {
      const message = JSON.parse(raw)
      calls.push(message)
      socket.end(JSON.stringify({
        ok: true,
        result: {
          alreadyLinked: false,
          sourceDir: message.params?.sourceDir,
          submission: { revision: 'git-rev' },
        },
      }) + '\n')
    })
  })
  return new Promise(resolve => {
    server.listen(socketPath, () => resolve({
      calls,
      socketPath,
      close: () => new Promise(done => server.close(() => {
        fs.rmSync(socketPath, { force: true })
        done()
      })),
    }))
  })
}

test('classroom setup posts course, assignment, and frozen handout through existing API routes', async () => {
  const fixture = await classroomServer()
  const configDir = fs.mkdtempSync(join(os.tmpdir(), 'tlda-classroom-config-'))
  fs.writeFileSync(join(configDir, 'daemon.yaml'), `environments:
  default: testing
  values:
    testing:
      database: ${fixture.url}
      store: ${fixture.url}
      licenseKey: ""
`)
  const daemon = await daemonServer(configDir)
  try {
    const result = await runCli([
      '--env', 'testing',
      'classroom', 'setup',
      '--server', fixture.url,
      '--token', 'rw-token',
      '--course', 'qtm285',
      '--course-title', 'QTM 285',
      '--instructor-preferred-name', 'Professor Example',
      '--instructor-login', 'professor-example',
      '--assignment', 'hw1',
      '--assignment-title', 'Homework 1',
      '--due', '2026-09-01T20:00:00Z',
      '--homework-root', COURSE,
      '--homework', 'homework/hw1.qmd',
      '--handout-generator', 'bin/make-handout.py',
      '--solution-filter', 'homework/solution-callout.lua',
      '--project-prefix', 'hw1',
      '--solutions-version', 'solutions-rev',
    ], { env: { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing' } })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /Classroom setup complete/)
    // Emitting nothing for the length of a render reads as a hang.
    assert.match(result.stderr, /Rendering solutions: homework\/hw1\.qmd/)
    assert.match(result.stderr, /Generating handout source with bin\/make-handout\.py/)
    assert.match(result.stderr, /Linking project 1 of 3: hw1-source/)
    assert.match(result.stderr, /Linking project 3 of 3: hw1-solutions/)
    // The frozen template is read as source text: strayAnswers diffs the
    // student's upload against it and missingAnswers reads the answer-block ids
    // out of it. So it names the generated handout QMD inside the source
    // project -- not the master, which carries no answer blocks and left
    // missingAnswers unable to fire.
    assert.match(result.stdout, /Template frozen: hw1-source\/homework\/handouts\/hw1\/hw1\.qmd@handout-rev/)
    assert.match(result.stdout, /Handout: hw1-handout/)
    // The generator writes its dependencies beside the handout, so the handout
    // gets a directory of its own rather than sitting next to the master — where
    // it would make the generator copy --solution-filter onto itself. The web
    // companion is rendered beside the master; the ZIP source stays nested.
    assert.match(result.stderr, /Rendering handout: homework\/hw1\.handout\.qmd/)
    assert.match(result.stdout, /Source: hw1-source/)
    assert.match(result.stdout, /Generated from: homework\/hw1\.qmd/)
    assert.match(result.stdout, /Filters: handout=bin\/make-handout\.py; solution=homework\/solution-callout\.lua/)
    assert.match(result.stdout, /Solutions: hw1-solutions@solutions-rev/)
    // The project in the registration path is the one the STUDENT opens, so it
    // is the handout. Naming the source project here serves them the master,
    // solutions and all: that project's mainFile is the master QMD, and
    // documentAccess does not restrict it — a source key is neither a solutions
    // doc nor a submission, so it is readable by anybody. This assertion was
    // previously unanchored at `course=qtm285`, which is why pointing it at the
    // source passed unnoticed from 2026-08-28.
    assert.match(result.stdout, /Registration: \?workspace=classroom-register&course=qtm285&project=hw1-handout$/m)
    assert.doesNotMatch(result.stdout, /Registration:.*project=hw1-source/)
    assert.doesNotMatch(result.stdout, /name=/)
    assert.deepEqual(fixture.requests.map(req => `${req.method} ${req.url}`), [
      'GET /api/health',
      'POST /api/projects',
      'GET /api/projects/hw1-source',
      'POST /api/projects',
      'GET /api/projects/hw1-handout',
      'POST /api/projects',
      'GET /api/projects/hw1-solutions',
      'POST /api/classroom/courses',
      'POST /api/classroom/courses/qtm285/assignments',
      'PUT /api/classroom/assignments/hw1/template',
      'POST /api/classroom/courses/qtm285/instructor-handoff',
    ])
    assert.deepEqual(fixture.requests[1].body, { name: 'hw1-source', title: 'Homework 1 source', mainFile: 'homework/hw1.qmd', format: 'qmd' })
    assert.deepEqual(fixture.requests[3].body, { name: 'hw1-handout', title: 'Homework 1 handout', mainFile: 'hw1-handout.html', format: 'html' })
    assert.deepEqual(fixture.requests[5].body, { name: 'hw1-solutions', title: 'Homework 1 solutions', mainFile: 'hw1-solution.html', format: 'html' })
    assert.equal(daemon.calls[0].params.preflightOnly, true)
    const links = daemon.calls.filter(call => !call.params.preflightOnly)
    assert.equal(links.length, 3)
    assert.deepEqual(links.map(call => call.op), ['project-source-link', 'project-source-link', 'project-source-link'])
    assert.deepEqual(links.map(call => call.params.project), ['hw1-source', 'hw1-handout', 'hw1-solutions'])
    // The gated-box proof: every link carries the caller's server AND the
    // caller's RW token to the daemon's seed push. Without both, the daemon
    // builds the push from its own (empty, in the gated sandbox) values and
    // the push prompts and dies with `could not read Password`.
    assert.deepEqual(links.map(call => call.params.server), [fixture.url, fixture.url, fixture.url])
    assert.deepEqual(links.map(call => call.params.token), ['rw-token', 'rw-token', 'rw-token'])
    assert.deepEqual(links.map(call => call.params.documentRoots), [
      ['homework/hw1.qmd'],
      ['hw1-handout.html'],
      ['hw1-solution.html'],
    ])
    const handoutDir = links[1].params.sourceDir
    const solutionDir = links[2].params.sourceDir
    const sourceDir = links[0].params.sourceDir
    assert.match(fs.readFileSync(join(handoutDir, '.git/HEAD'), 'utf8'), /refs\/heads/)
    assert.match(fs.readFileSync(join(solutionDir, '.git/HEAD'), 'utf8'), /refs\/heads/)
    // The generated fixture's _quarto.yml names this chapter. Omitting it lets
    // the local variant renders pass while the linked source project fails.
    assert.equal(fs.existsSync(join(sourceDir, 'homework/handouts/hw1/hw1.qmd')), true)
    assert.equal(fs.existsSync(join(sourceDir, 'homework/handouts/hw1/hw1_cache')), false)
    const handoutHtml = fs.readFileSync(join(handoutDir, 'hw1-handout.html'), 'utf8')
    const solutionHtml = fs.readFileSync(join(solutionDir, 'hw1-solution.html'), 'utf8')
    assert.match(solutionHtml, /callout-solution/)
    assert.match(solutionHtml, /Fifty-five/)
    assert.doesNotMatch(handoutHtml, /callout-solution/)
    assert.doesNotMatch(handoutHtml, /Fifty-five/)
    assert.match(handoutHtml, /ans-sum/)
    assert.deepEqual(fixture.requests[7].body, {
      id: 'qtm285',
      title: 'QTM 285',
      preferredName: 'Professor Example',
      instructorDisplayName: 'Professor Example',
      instructorUniversityLogin: 'professor-example',
    })
    // The real CLI/setup path: the assignment and the template freeze both
    // carry the minted per-person token from the course response through the
    // actual helper — never the bearer. Requests 7 and 8 ARE the proof.
    assert.equal(fixture.requests[8].classroomToken, 'minted-instructor-token')
    assert.equal(fixture.requests[9].classroomToken, 'minted-instructor-token')
    // The token stays in memory for this run: nothing prints it.
    assert.doesNotMatch(result.stdout, /minted-instructor-token/)
    assert.doesNotMatch(result.stdout, /First instructor token/)
    // The handoff is the same run's last spend of the minted token: it carries
    // the classroom header and names this assignment, and what setup prints is
    // the opaque code URL — never the token.
    assert.equal(fixture.requests[10].classroomToken, 'minted-instructor-token')
    assert.deepEqual(fixture.requests[10].body, { assignment: 'hw1' })
    assert.match(result.stdout, /Instructor login: .*handoff=opaque-code/m)
    assert.match(result.stdout, /^  Marking: +https:\/\/class\.example\/docs\/hw1-solutions\/app\/hw1-solution\.html\?course=qtm285$/m)
    assert.doesNotMatch(result.stdout, /workspace=classroom-problems/)
    assert.deepEqual(fixture.requests[8].body, {
      id: 'hw1',
      title: 'Homework 1',
      dueAt: '2026-09-01T20:00:00Z',
      sourceDocKey: 'hw1-source',
      // Recorded because it cannot be derived: --handout names the project
      // anything, so `<prefix>-handout` is a default rather than a fact. The
      // gradebook's repair link reads it to send a student to the handout
      // instead of the master.
      handoutDocKey: 'hw1-handout',
      bookPageFile: 'hw1-solution.html',
      handoutFilter: 'bin/make-handout.py',
      solutionFilter: 'homework/solution-callout.lua',
      solutionsDocKey: 'hw1-solutions',
      solutionsVersion: 'solutions-rev',
    })
    // The freeze names a file as well as a project: the template is read as
    // source text, so it must be the generated handout QMD -- the master carries
    // no answer blocks, which left missingAnswers unable to fire at all.
    assert.deepEqual(fixture.requests[9].body, {
      templateDocKey: 'hw1-source', templateFile: 'homework/handouts/hw1/hw1.qmd', templateSourceFile: 'homework/hw1.qmd',
    })
  } finally {
    await daemon.close()
    fs.rmSync(configDir, { recursive: true, force: true })
    await fixture.close()
  }
})

test('classroom setup stops on a course-only re-run instead of bearer-401ing the gated calls', async () => {
  // A re-run against a bootstrapped course gets course-only: no token, no
  // supported instructor identity to continue with. Setup must stop at that
  // boundary rather than drifting back to the bearer and 401ing on the
  // instructor-gated assignment and template routes.
  const fixture = await classroomServer({ withInstructorToken: false })
  const configDir = fs.mkdtempSync(join(os.tmpdir(), 'tlda-classroom-config-'))
  fs.writeFileSync(join(configDir, 'daemon.yaml'), `environments:
  default: testing
  values:
    testing:
      database: ${fixture.url}
      store: ${fixture.url}
      licenseKey: ""
`)
  const daemon = await daemonServer(configDir)
  try {
    const result = await runCli([
      '--env', 'testing',
      'classroom', 'setup',
      '--server', fixture.url,
      '--token', 'rw-token',
      '--course', 'qtm285',
      '--course-title', 'QTM 285',
      '--instructor-preferred-name', 'Professor Example',
      '--instructor-login', 'professor-example',
      '--assignment', 'hw1',
      '--assignment-title', 'Homework 1',
      '--due', '2026-09-01T20:00:00Z',
      '--homework-root', COURSE,
      '--homework', 'homework/hw1.qmd',
      '--handout-generator', 'bin/make-handout.py',
      '--solution-filter', 'homework/solution-callout.lua',
      '--project-prefix', 'hw1',
      '--solutions-version', 'solutions-rev',
    ], { env: { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing' } })
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /already bootstrapped/)
    assert.match(result.stderr, /unsupported/)
    // The stop lands before any instructor-gated call: the log holds the
    // course POST and nothing after it.
    assert.deepEqual(fixture.requests.map(req => `${req.method} ${req.url}`).slice(7), [
      'POST /api/classroom/courses',
    ])
  } finally {
    await daemon.close()
    fs.rmSync(configDir, { recursive: true, force: true })
    await fixture.close()
  }
})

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

test('setup adds to an existing course using its instructor token file without bootstrap or rotation', async () => {
  const fixture = await classroomServer({ withInstructorToken: false })
  const configDir = fs.mkdtempSync(join(os.tmpdir(), 'tlda-classroom-existing-config-'))
  fs.writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: testing\n  values:\n    testing:\n      database: ${fixture.url}\n      store: ${fixture.url}\n      licenseKey: ""\n`)
  const tokenFile = join(configDir, 'instructor.token')
  fs.writeFileSync(tokenFile, 'existing-instructor-token\n', { mode: 0o600 })
  const daemon = await daemonServer(configDir)
  try {
    const result = await runCli([
      '--env', 'testing', 'classroom', 'setup', '--server', fixture.url,
      '--token', 'rw-token', '--instructor-token-file', tokenFile,
      '--course', 'qtm285', '--course-title', 'Sample Course',
      '--assignment', 'hw1', '--assignment-title', 'Second assignment', '--due', '2026-11-05T23:59:00-05:00',
      '--homework-root', COURSE, '--homework', 'homework/hw1.qmd',
      '--handout-generator', 'bin/make-handout.py', '--solution-filter', 'homework/solution-callout.lua',
      '--project-prefix', 'second-assignment', '--work-dir', join(configDir, 'rendered'),
    ], { env: { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing' } })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /Classroom setup complete/)
    assert.doesNotMatch(result.stdout + result.stderr, /existing-instructor-token/)
    assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'existing-instructor-token\n')
    const classroom = fixture.requests.filter(req => req.url.startsWith('/api/classroom/'))
    assert.deepEqual(classroom.map(req => `${req.method} ${req.url}`), [
      'GET /api/classroom/me?course=qtm285',
      'POST /api/classroom/courses/qtm285/assignments',
      'PUT /api/classroom/assignments/hw1/template',
      'POST /api/classroom/courses/qtm285/instructor-handoff',
    ])
    assert.ok(classroom.every(req => req.classroomToken === 'existing-instructor-token'))
    assert.equal(fixture.requests[0].url, '/api/health', 'the quiet-window state is read first')
    assert.equal(fixture.requests[1].url, '/api/classroom/me?course=qtm285', 'identity is checked before project mutations')
    assert.equal(daemon.calls.filter(call => !call.params.preflightOnly).length, 3)
  } finally {
    await daemon.close()
    fs.rmSync(configDir, { recursive: true, force: true })
    await fixture.close()
  }
})

for (const [label, token, existingRole, existingCourse] of [
  ['empty file', '', 'instructor', 'qtm285'],
  ['missing file', null, 'instructor', 'qtm285'],
  ['invalid token', 'invalid-instructor-token', 'instructor', 'qtm285'],
  ['student token', 'existing-instructor-token', 'student', 'qtm285'],
  ['other course', 'existing-instructor-token', 'instructor', 'other-course'],
]) {
  test(`existing-course setup refuses ${label} before rendering or project/course mutations`, async () => {
    const fixture = await classroomServer({ withInstructorToken: false, existingRole, existingCourse })
    const root = fs.mkdtempSync(join(os.tmpdir(), 'tlda-existing-refusal-'))
    const tokenFile = join(root, 'instructor.token')
    if (token !== null) fs.writeFileSync(tokenFile, token, { mode: 0o600 })
    try {
      const result = await runCli([
        'classroom', 'setup', '--server', fixture.url, '--token', 'rw-token',
        '--instructor-token-file', tokenFile, '--course', 'qtm285', '--course-title', 'Course',
        '--assignment', 'hw1', '--assignment-title', 'HW', '--due', '2026-11-05T23:59:00-05:00',
        '--homework-root', COURSE, '--homework', 'homework/hw1.qmd', '--handout-generator', 'bin/make-handout.py',
        '--work-dir', join(root, 'render-must-not-exist'),
      ])
      assert.notEqual(result.code, 0)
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
  try {
    const result = await runCli([
      'classroom', 'setup', '--server', fixture.url, '--token', 'rw-token',
      '--instructor-token-file', tokenFile, '--course', 'qtm285', '--course-title', 'Course',
      '--assignment', 'hw1', '--assignment-title', 'HW', '--due', '2026-11-05T23:59:00-05:00',
      '--homework-root', COURSE, '--homework', 'homework/hw1.qmd', '--handout-generator', 'bin/make-handout.py',
      '--work-dir', join(root, 'render-must-not-exist'),
    ])
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /tlda classroom setup was refused before anything was changed: server http:\/\/127\.0\.0\.1:\d+ reported, at Tue 10:30 \(America\/New_York\), evaluated 2026-12-01T15:30:00\.000Z, that it is inside the quiet window Tue 10:00-11:15 \(America\/New_York\)/)
    assert.equal(fs.existsSync(join(root, 'render-must-not-exist')), false)
    assert.deepEqual(fixture.requests.map(req => `${req.method} ${req.url}`), ['GET /api/health'], 'only the quiet-window state was read')
  } finally {
    await fixture.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
