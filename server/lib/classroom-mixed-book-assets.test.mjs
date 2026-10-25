import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import express from 'express'

test('mixed qmd book keeps operator chapter access and gates only assigned solution dependencies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-mixed-book-assets-'))
  const config = join(root, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
  process.env.TLDA_CONFIG_DIR = config
  process.env.TLDA_TOKEN_AGENT = 'operator-token'
  const { initAuth, requireRead } = await import('./auth.mjs')
  const { ClassroomStore } = await import('./classroom-store.mjs')
  const { classroomPrincipal } = await import('../routes/classroom.mjs')
  const { canonicalizeDocsRequest, createClassroomOutputAssetGate } = await import('./classroom-doc-assets.mjs')
  initAuth()
  const store = new ClassroomStore(join(root, 'classroom.db'))
  store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'student-token' })
  store.registerInstructor({ courseId: 'course', displayName: 'Instructor', universityLogin: 'instructor', token: 'instructor-token' })
  // The deployed book has six assignments pointing at individual outputs,
  // while its unrelated chapter has an explicit project-source identity.
  const homework = ['descriptive', 'calibration', 'calibration-binary', 'bootstrap', 'random-variables-and-moments', 'comparing-estimators']
  for (const [index, name] of homework.entries()) store.upsertAssignment({
    id: `week${index}`, courseId: 'course', title: name, dueAt: '2030-01-01',
    solutionsDocKey: 'book', sourceDocKey: index === 1 ? 'separate-source' : null,
    bookPageFile: `homework/homework-${name}.html`,
  })
  const ordinary = '_book/chapters/chapter-adjusted-comparisons.html'
  const figure = '_book/chapters/chapter-adjusted-comparisons_files/figure-html/fig-bootstrap-comparison-1.svg'
  const solution = '_book/homework/homework-descriptive.html'
  const answer = '_book/homework/homework-descriptive_files/figure-html/answer-1.svg'
  const output = join(root, 'book', 'output')
  const put = (file, text) => {
    const target = join(output, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  put('page-info.json', JSON.stringify([
    { file: ordinary, source: { type: 'project-source', format: 'qmd', file: 'chapters/chapter-adjusted-comparisons.qmd' } },
    { file: solution, source: { type: 'project-source', format: 'qmd', file: 'homework/homework-descriptive.qmd' } },
  ]))
  put(ordinary, '<img src="chapter-adjusted-comparisons_files/figure-html/fig-bootstrap-comparison-1.svg">')
  put(figure, '<svg>ordinary chapter figure</svg>')
  put(solution, '<img src="homework-descriptive_files/figure-html/answer-1.svg">')
  put(answer, '<svg>solution figure</svg>')
  const servers = []
  const start = async gated => {
    const app = express()
    app.use('/docs', canonicalizeDocsRequest)
    if (gated) app.use('/docs', createClassroomOutputAssetGate({ store, projectsDir: root, resolvePrincipal: classroomPrincipal }))
    app.use('/docs/book', requireRead, express.static(output))
    const server = app.listen(0, '127.0.0.1')
    servers.push(server)
    await new Promise(resolve => server.once('listening', resolve))
    return `http://127.0.0.1:${server.address().port}/docs/book/`
  }
  const operator = { authorization: 'Bearer operator-token' }
  const student = { cookie: 'tlda_classroom_token=student-token' }
  const instructor = { cookie: 'tlda_classroom_token=instructor-token' }
  try {
    const before = await start(false)
    const after = await start(true)
    for (const base of [before, after]) {
      assert.equal((await fetch(base + ordinary, { headers: operator })).status, 200)
      const image = await fetch(base + figure, { headers: operator })
      assert.equal(image.status, 200, 'operator ordinary qmd figure retains its pre-patch access')
      assert.equal(await image.text(), '<svg>ordinary chapter figure</svg>')
      assert.equal((await fetch(base + figure)).status, 401, 'ordinary qmd figure does not become public')
      assert.equal((await fetch(base + figure, { headers: instructor })).status, 401, 'ordinary figure retains downstream admission for classroom identities too')
    }
    for (const headers of [{}, operator, student]) assert.equal((await fetch(after + answer, { headers })).status, 403)
    assert.equal((await fetch(after + answer, { headers: instructor })).status, 200)
    store.submit({ assignmentId: 'week1', studentId: 'student', contentRef: 'unrelated-submission' })
    assert.equal((await fetch(after + answer, { headers: student })).status, 403)
    store.submit({ assignmentId: 'week0', studentId: 'student', contentRef: 'matching-submission' })
    assert.equal((await fetch(after + answer, { headers: student })).status, 200)
    // Missing output identity cannot grant a submitted student the whole book.
    store.upsertAssignment({ id: 'unmapped', courseId: 'course', title: 'Missing output identity', dueAt: '2030-01-01', solutionsDocKey: 'book' })
    store.submit({ assignmentId: 'unmapped', studentId: 'student', contentRef: 'unmapped-submission' })
    assert.equal((await fetch(after + answer, { headers: student })).status, 403)
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
