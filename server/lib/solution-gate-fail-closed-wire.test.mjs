// Solution pages fail closed, over a real socket against a real server.
//
// Skip, chat#10483037: "it is not fucking possible, for anyone to look at a
// fucking solution." The hole this closes: a project no assignment claims was
// served openly, solutions and all, to the class's shared read link and to any
// student. On a server that has a course, or for a student, such a page is now
// refused unless an instructor asks. The counterfactuals matter as much: a
// public chapter (which shows its solutions on purpose), a clean handout and
// its figures stay readable, and an authoring server with no course serves its
// author exactly as before.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { request } from 'node:https'
import test from 'node:test'

import { ClassroomStore } from './classroom-store.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

const PROJECT = 'hw-unregistered'
const COURSE = 'qtm285'
const STUDENT_TOKEN = 'tok-student-ada'
const INSTRUCTOR_TOKEN = 'tok-prof'
const SOLUTION_BLOCK = '<div class="callout callout-style-simple callout-solution no-icon callout-titled"><p>The answer is 4.</p></div>'
// A chapter shows its worked solutions on purpose; distinct text so a test can tell them apart.
const CHAPTER_SOLUTION = '<div class="callout callout-style-simple callout-solution no-icon callout-titled"><p>Chapter worked example.</p></div>'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bd0000000049454e44ae426082', 'hex')

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', c => { output += c })
  child.stderr.on('data', c => { output += c })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(r => setTimeout(r, 25))
  }
}

function get(port, path, token = null) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path, method: 'GET', rejectUnauthorized: false,
      headers: token ? { 'x-tlda-student-token': token } : {},
    }, res => {
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

function write(root, rel, content) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** A homework project as an authoring build leaves it: handout, master, a chapter, an unmarked leak. */
function seedProject(projectsDir) {
  const output = join(projectsDir, PROJECT, 'output')
  const page = (file, source, extra = {}) => ({ file, title: file, width: 1041, height: 1000, source: { file: source }, ...extra })
  write(output, 'page-info.json', JSON.stringify([
    page('homework/hw-solutions.html', 'homework/hw.qmd', { variant: 'solutions' }),
    page('homework/hw.html', 'homework/hw.qmd'),
    page('chapters/ch.html', 'chapters/ch.qmd'),
  ]))
  write(output, 'homework/hw.html', '<html><body><p>Exercise 1</p><img src="hw_files/figure/q.png"></body></html>')
  write(output, 'homework/hw_files/figure/q.png', PNG)
  write(output, 'homework/hw-solutions.html', `<html><body><p>Exercise 1</p>${SOLUTION_BLOCK}<img src="hw-solutions_files/figure/a.png"></body></html>`)
  write(output, 'homework/hw-solutions_files/figure/a.png', PNG)
  // A handout that leaked a solution and is in no page list.
  write(output, 'homework/leaky.html', `<html><body>${SOLUTION_BLOCK}</body></html>`)
  write(output, 'chapters/ch.html', `<html><body><p>Chapter</p>${CHAPTER_SOLUTION}<img src="ch_files/figure/c.png"></body></html>`)
  write(output, 'chapters/ch_files/figure/c.png', PNG)
  write(join(projectsDir, PROJECT), 'history/shadow-abc1234/quarto/homework/hw-solutions.html', `<html><body>${SOLUTION_BLOCK}</body></html>`)
  write(join(projectsDir, PROJECT), 'history/shadow-abc1234/quarto/homework/hw-solutions_files/figure/a.png', PNG)
  // Downloads beside the handout: the key is a solution by name, the handout zip is not.
  write(output, 'homework/handouts/hw-solutions.zip', 'answers')
  write(output, 'homework/handouts/hw-handout.zip', 'starter')
  // The app half a publish fetches raw.
  write(output, 'app/homework/hw-solutions.html', `<html><body>${SOLUTION_BLOCK}</body></html>`)
  write(output, 'app/homework/hw.html', '<html><body><p>Exercise 1</p></body></html>')
  // An html-format project, so `_combined.html` concatenates its pages.
  write(join(projectsDir, PROJECT), 'project.json', JSON.stringify({ name: PROJECT, format: 'html' }))
}

function seedClassroom(dbPath) {
  const store = new ClassroomStore(dbPath)
  store.upsertCourse({ id: COURSE, title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: COURSE, displayName: 'Prof', universityLogin: 'prof', token: INSTRUCTOR_TOKEN })
  store.registerStudent({ courseId: COURSE, preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: STUDENT_TOKEN })
  store.db.close?.()
}

async function withServer({ classroom }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-solution-gate-'))
  const projectsDir = join(dir, 'projects')
  mkdirSync(projectsDir, { recursive: true })
  seedProject(projectsDir)
  const classroomDb = join(dir, 'classroom.db')
  if (classroom) seedClassroom(classroomDb)
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: projectsDir,
      TLDA_FLEET_DB: join(dir, 'fleet.db'), TLDA_CLASSROOM_DB: classroomDb, TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    await waitForServer(child)
    await fn(port)
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
}

const SOLUTION_PATHS = [
  `/docs/${PROJECT}/homework/hw-solutions.html`,
  `/docs/${PROJECT}/homework/leaky.html`,
  `/docs/${PROJECT}/homework/hw-solutions_files/figure/a.png`,
  `/docs/${PROJECT}/history/shadow-abc1234/quarto/homework/hw-solutions.html`,
  `/static/${PROJECT}/homework/hw-solutions.html`,
  `/docs/${PROJECT}/history/shadow-abc1234/quarto/homework/hw-solutions_files/figure/a.png`,
  `/docs/${PROJECT}/homework/handouts/hw-solutions.zip`,
  `/docs/${PROJECT}/app/homework/hw-solutions.html?_tldaPublishRaw=1`,
]
const PUBLIC_PATHS = [
  `/docs/${PROJECT}/homework/hw.html`,
  `/docs/${PROJECT}/homework/hw_files/figure/q.png`,
  `/docs/${PROJECT}/chapters/ch.html`,
  `/docs/${PROJECT}/chapters/ch_files/figure/c.png`,
  `/docs/${PROJECT}/homework/handouts/hw-handout.zip`,
  `/docs/${PROJECT}/app/homework/hw.html?_tldaPublishRaw=1`,
]

test('on a classroom server, an unregistered solution page is refused to the shared read link and to a student', async () => {
  await withServer({ classroom: true }, async port => {
    for (const token of [null, STUDENT_TOKEN]) {
      for (const path of SOLUTION_PATHS) {
        const res = await get(port, path, token)
        assert.equal(res.status, 403, `${token ? 'student' : 'shared read'} ${path}: expected 403, got ${res.status} ${res.location || res.body.slice(0, 120)}`)
      }
    }
    // Counterfactuals: the public pages and figures are still served.
    for (const path of PUBLIC_PATHS) {
      const res = await get(port, path)
      assert.equal(res.status, 200, `shared read ${path}: expected 200, got ${res.status} ${res.body.slice(0, 120)}`)
    }
    // The combined page leaves the solutions page out for them, and keeps the rest.
    for (const token of [null, STUDENT_TOKEN]) {
      const combined = await get(port, `/docs/${PROJECT}/_combined.html`, token)
      assert.equal(combined.status, 200, `${token ? 'student' : 'shared read'} _combined.html: ${combined.status} ${combined.body.slice(0, 120)}`)
      assert.doesNotMatch(combined.body, /The answer is 4\./)
      assert.match(combined.body, /Exercise 1/)
      assert.match(combined.body, /Chapter worked example\./)
    }
    const instructorCombined = await get(port, `/docs/${PROJECT}/_combined.html`, INSTRUCTOR_TOKEN)
    assert.match(instructorCombined.body, /The answer is 4\./, 'an instructor\'s combined page keeps the solutions')
    // An instructor of the course reads the solutions.
    for (const path of [`/docs/${PROJECT}/homework/hw-solutions.html`, `/docs/${PROJECT}/homework/hw-solutions_files/figure/a.png`]) {
      const res = await get(port, path, INSTRUCTOR_TOKEN)
      assert.equal(res.status, 200, `instructor ${path}: expected 200, got ${res.status} ${res.body.slice(0, 120)}`)
    }
  })
})

test('an authoring server with no course serves its author the whole homework as before', async () => {
  await withServer({ classroom: false }, async port => {
    for (const path of [`/docs/${PROJECT}/homework/hw-solutions.html`, `/docs/${PROJECT}/homework/hw-solutions_files/figure/a.png`, ...PUBLIC_PATHS]) {
      const res = await get(port, path)
      assert.equal(res.status, 200, `${path}: expected 200, got ${res.status} ${res.body.slice(0, 120)}`)
    }
    const combined = await get(port, `/docs/${PROJECT}/_combined.html`)
    assert.match(combined.body, /The answer is 4\./, 'the author\'s combined page keeps the solutions')
  })
})
