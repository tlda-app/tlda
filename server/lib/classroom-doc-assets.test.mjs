import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import test from 'node:test'
import express from 'express'
import { ClassroomStore } from './classroom-store.mjs'
import { canonicalizeDocsRequest, classroomOutputAssetAccess, createClassroomOutputAssetGate, isPublicFrameworkAsset } from './classroom-doc-assets.mjs'
import { classroomPrincipal } from '../routes/classroom.mjs'
import { classroomSetupRecords } from '../../cli/lib/classroom-render.mjs'

test('solution assets are entitled, public chapter figures and framework assets stay public', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-classroom-assets-'))
  const store = new ClassroomStore(join(root, 'classroom.db'))
  store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
  store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'student-token' })
  store.registerInstructor({ courseId: 'course', displayName: 'Teacher', universityLogin: 'teacher', token: 'instructor-token' })
  for (const [id, page] of [['first', 'homework/first.html'], ['second', 'homework/second.html']]) {
    store.upsertAssignment({ id, courseId: 'course', title: id, dueAt: '2030-01-01', sourceDocKey: 'book', solutionsDocKey: 'solutions', bookPageFile: page })
    store.freezeTemplate(id, { templateDocKey: 'book', templateVersion: 'accepted', templateSourceFile: `homework/${id}.qmd` })
  }
  const setup = classroomSetupRecords({ rendered: { homeworkPath: 'assignments/unmarked.qmd', solutionOutput: 'unmarked-solution.html', handoutSource: 'assignments/handouts/unmarked/unmarked.qmd' },
    assignmentId: 'unmarked', assignmentTitle: 'Unmarked master', dueAt: '2030-01-01', sourceDocKey: 'book', solutionsDocKey: 'solutions', handoutDocKey: 'handout' })
  store.upsertAssignment({ ...setup.assignment, courseId: 'course' })
  store.freezeTemplate('unmarked', { ...setup.template, templateVersion: 'accepted' })
  store.upsertAssignment({ id: 'unknown', courseId: 'course', title: 'Missing source mapping', dueAt: '2030-01-01', sourceDocKey: 'unknown-source', solutionsDocKey: 'unknown-solutions' })
  const put = (project, file, text) => {
    const target = join(root, project, 'output', file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  for (const project of ['book', 'solutions']) {
    put(project, 'page-info.json', JSON.stringify([
      ...(project === 'book' ? [
        { file: 'chapters/public.html', source: { file: 'chapters/public.qmd' } },
        { file: 'assignments/unmarked.html', source: { file: 'assignments/unmarked.qmd' } },
        { file: 'assignments/student.html', source: { file: 'assignments/unmarked.handout.qmd' } },
      ] : []),
      { file: 'homework/first.solutions.html', variant: 'solutions', source: { file: 'homework/first.solutions.qmd' } },
      { file: 'homework/second.solutions.html', variant: 'solutions', source: { file: 'homework/second.solutions.qmd' } },
    ]))
    put(project, 'chapters/public.html', '<img src="public_files/figure.png">')
    put(project, 'chapters/public_files/figure.png', 'public figure')
    for (const id of ['first', 'second']) {
      put(project, `homework/${id}.solutions.html`, `<img src="${id}_files/figure.png"><script src="../site_libs/quarto.js"></script>`)
      put(project, `homework/${id}_files/figure.png`, `${id} solution figure`)
    }
    put(project, 'site_libs/quarto.js', '// public framework')
    for (const ext of ['zip', 'pdf', 'qmd', 'json']) put(project, `downloads/unknown.${ext}`, 'instructor artifact')
  }
  put('book', 'assignments/unmarked.html', '<img src="master_files/answer.png">')
  put('book', 'assignments/master_files/answer.png', 'unmarked master answer')
  put('book', 'assignments/student.html', '<img src="student_files/question.png">')
  put('book', 'assignments/student_files/question.png', 'public handout figure')
  put('handout', 'figures/question.png', 'dedicated handout figure')
  put('unknown-source', 'page-info.json', JSON.stringify([{ file: 'ordinary.html', source: { file: 'unknown.qmd' } }]))
  put('unknown-source', 'ordinary.html', '<img src="ordinary_files/answer.png">')
  put('unknown-source', 'ordinary_files/answer.png', 'unknown source answer')
  const app = express()
  assert.deepEqual(await classroomOutputAssetAccess({ store, name: 'book', principal: null,
    filePath: 'chapters/public_files/figure.png', outputRoot: join(root, 'book', 'output') }), { restricted: true, allowed: true, public: true })
  app.use('/docs', canonicalizeDocsRequest, createClassroomOutputAssetGate({ store, projectsDir: root, resolvePrincipal: classroomPrincipal }))
  // Existing html-format output serving stays public for ordinary dependencies.
  app.use('/docs/:name', (req, res, next) => {
    if (/\.html$/i.test(req.docsAsset.filePath)) return next()
    return express.static(join(root, req.params.name, 'output'))(req, res, next)
  })
  // The existing downstream operator boundary must see the canonical path;
  // a site_libs segment that disappeared cannot confer its public exemption.
  app.use('/docs', (req, res) => res.status(isPublicFrameworkAsset(req.docsAsset?.filePath || '') ? 404 : 401).end())
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const port = server.address().port
  const request = (file, token) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: file,
      headers: token ? { cookie: `tlda_classroom_token=${token}` } : {},
    }, res => { let body = ''; res.on('data', chunk => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode, body, cache: res.headers['cache-control'] })) })
    req.on('error', reject)
  })
  try {
    for (const token of [null, 'unenrolled-token', 'student-token']) {
      for (const project of ['book', 'solutions']) {
        assert.equal((await request(`/docs/${project}/homework/first_files/figure.png`, token)).status, 403)
        for (const ext of ['zip', 'pdf', 'qmd', 'json']) assert.equal((await request(`/docs/${project}/downloads/unknown.${ext}`, token)).status, 403)
      }
      assert.equal((await request('/docs/book/chapters/public_files/figure.png', token)).status, 200)
      assert.equal((await request('/docs/book/site_libs/quarto.js', token)).status, 200)
      assert.equal((await request('/docs/book/assignments/master_files/answer.png', token)).status, 403)
      assert.equal((await request('/docs/book/assignments/student_files/question.png', token)).status, 200)
      assert.equal((await request('/docs/unknown-source/ordinary_files/answer.png', token)).status, 403)
    }
    for (const project of ['book', 'solutions']) {
      const image = await request(`/docs/${project}/homework/first_files/figure.png`, 'instructor-token')
      assert.equal(image.status, 200)
      assert.equal(image.body, 'first solution figure')
      assert.equal(image.cache, 'private, no-store')
      assert.equal((await request(`/docs/${project}/downloads/unknown.zip`, 'instructor-token')).status, 200)
    }
    store.submit({ assignmentId: 'first', studentId: 'student', contentRef: 'disposable-submission' })
    assert.equal((await request('/docs/book/assignments/master_files/answer.png', 'instructor-token')).status, 200)
    assert.equal((await request('/docs/book/assignments/master_files/answer.png', 'student-token')).status, 403)
    store.submit({ assignmentId: 'unmarked', studentId: 'student', contentRef: 'disposable-unmarked-submission' })
    assert.equal((await request('/docs/book/assignments/master_files/answer.png', 'student-token')).status, 200)
    store.submit({ assignmentId: 'unknown', studentId: 'student', contentRef: 'disposable-unknown-submission' })
    assert.equal((await request('/docs/unknown-source/ordinary_files/answer.png', 'student-token')).status, 403)
    assert.equal((await request('/docs/unknown-source/ordinary_files/answer.png', 'instructor-token')).status, 200)
    for (const project of ['book', 'solutions']) {
      assert.equal((await request(`/docs/${project}/homework/first_files/figure.png`, 'student-token')).status, 200)
      assert.equal((await request(`/docs/${project}/homework/second_files/figure.png`, 'student-token')).status, 403)
      assert.equal((await request(`/docs/${project}/downloads/unknown.zip`, 'student-token')).status, 403)
      for (const dots of ['..', '%2e%2e']) {
        assert.equal((await request(`/docs/${project}/site_libs/${dots}/homework/second_files/figure.png`, 'student-token')).status, 403)
        assert.equal((await request(`/docs/${project}/site_libs/${dots}/homework/second.solutions.html`)).status, 401)
        assert.equal((await request(`/docs/${project}/site_libs/${dots}/downloads/unknown.zip`)).status, 403)
      }
    }
    assert.equal((await request('/docs/book/%2e%2e/solutions/homework/first_files/figure.png')).status, 404)
    assert.equal((await request('/docs/book/history/shadow-1234567/quarto/site_libs/quarto.js')).status, 403)
    assert.equal((await request('/docs/ordinary/chapters/figure.png')).status, 401, 'unrelated projects retain downstream behavior')
  } finally {
    await new Promise(resolve => server.close(resolve))
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
