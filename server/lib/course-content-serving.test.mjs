import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import ts from 'typescript'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

test('content-off requires an explicit published-course destination', () => {
  assert.doesNotThrow(() => validateServerConfigTopLevel({}))
  assert.doesNotThrow(() => validateServerConfigTopLevel({ serveCourseContent: true }))
  assert.throws(() => validateServerConfigTopLevel({ serveCourseContent: 'false' }), /boolean/)
  assert.throws(() => validateServerConfigTopLevel({ serveCourseContent: false }), /classroomCourseUrl/)
  assert.throws(() => validateServerConfigTopLevel({ serveCourseContent: false, classroomCourseUrl: 'http://course.example/' }), /HTTPS/)
  assert.doesNotThrow(() => validateServerConfigTopLevel({ serveCourseContent: false, classroomCourseUrl: 'https://course.example/static/' }))
})

test('content setting changes only public serving registrations, leaving backend mounts and shell intact', () => {
  const text = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
  const source = ts.createSourceFile('server.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const routes = []
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.getText(source) === 'app' && ['get', 'post', 'use'].includes(node.expression.name.text)) {
      const route = node.arguments[0]?.getText(source)
      let conditional = false
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isIfStatement(parent) && parent.expression.getText(source).includes('serveCourseContent')) conditional = true
      }
      routes.push({ route, conditional })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const route of ["'/docs/manifest.json'", "'/static/:project{/*sourcePath}'", "'/publication'"]) {
    assert.ok(routes.some(entry => entry.route === route && entry.conditional), route)
  }
  for (const route of ["'/auth/login'", "'/api/auth/me'", "'/api/projects'", "'/api/classroom'", "'/api/local-image'", "'/api/livekit'", "'/api/playback/stream'", "'/health'", "'/katex'", "'/{*path}'"]) {
    assert.ok(routes.some(entry => entry.route === route && !entry.conditional), route)
  }
  assert.match(text, /app\.use\(fleetRouter\)/)
  assert.match(text, /app\.use\(createGitHttpHandler\(/)
  assert.match(text, /app\.use\(createHostedEventsRouter\(/)
  for (const route of ['/sync/', '/ws/terminal', '/ws/fleet-daemon', '/ws/fleet']) assert.ok(text.includes(`url.pathname${route === '/sync/' ? '.startsWith(' : ' === '}'${route}'`), route)
  assert.ok(text.indexOf('canonicalizeDocsRequest)') < text.indexOf('restrictCourseContent(app,'))
  assert.ok(text.indexOf('restrictCourseContent(app,') < text.indexOf("app.use('/docs', createClassroomOutputAssetGate"))
  assert.match(text, /if \(req\.classroomPrivateEmbeddedHtml\) return next\('route'\)/)
  assert.match(text, /solutionPages: req\.classroomPrivateOutputPages \|\| await classroomSolutionOutputPages/)
  const schema = readFileSync(new URL('../../config/deployments/pic/server.yaml', import.meta.url), 'utf8')
  assert.match(schema, /^serveCourseContent: false$/m)
})

const renderResult = process.env.TLDA_CLASSROOM_TEST_RENDER_RESULT
test('content-off retains authorized private outputs and refuses public course outputs', { skip: !renderResult, timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-content-serving-'))
  const config = join(root, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
  process.env.TLDA_CONFIG_DIR = config
  process.env.TLDA_TOKEN_AGENT = 'operator-token'
  const { initAuth, requireRead } = await import('./auth.mjs')
  const { ClassroomStore } = await import('./classroom-store.mjs')
  const { classroomPrincipal, requireClassroomDocumentAccess, requireClassroomDocumentReader } = await import('../routes/classroom.mjs')
  const { canonicalizeDocsRequest, createClassroomOutputAssetGate } = await import('./classroom-doc-assets.mjs')
  const { restrictCourseContent } = await import('./course-content-serving.mjs')
  const { copyClassroomFiles, copyRenderedVariantProject } = await import('../../cli/lib/classroom-render.mjs')
  const { retainArtifact } = await import('./build-artifacts.mjs')
  const { linkBook } = await import('./book-link.mjs')
  const { collectHtmlArtifactPaths } = await import('../../cli/lib/html-artifact-files.mjs')
  const { initProjectStore, closeProjectStore, createProject, updateProject } = await import('./project-store.mjs')
  initAuth()
  await initProjectStore(root)
  const store = new ClassroomStore(join(root, 'classroom.db'))
  const servers = []
  try {
    const rendered = JSON.parse(readFileSync(renderResult, 'utf8'))
    createProject({ name: 'render', mainFile: rendered.solutionOutput, format: 'html', documentRoots: [rendered.solutionOutput] })
    const staged = join(root, 'staged')
    const output = join(root, 'render', 'output')
    const assemble = async (mixed, declaredRoot = rendered.solutionOutput) => {
      rmSync(staged, { recursive: true, force: true })
      if (mixed) copyClassroomFiles(join(rendered.outDir, '_book'), staged, () => true)
      else copyRenderedVariantProject(join(rendered.outDir, '_book'), staged, rendered.solutionOutput, rendered.handoutOutput)
      await retainArtifact({ project: 'render', root: declaredRoot, fromDir: staged, sourceRevision: mixed ? 'mixed-course-render' : 'course-render', storeRoot: root })
      linkBook({ project: 'render', declaredRoots: [declaredRoot], into: output, storeRoot: root, log: () => {} })
      return JSON.parse(readFileSync(join(output, 'page-info.json'), 'utf8'))
    }
    let pages = await assemble(false)
    const page = pages.find(page => page.file === rendered.solutionOutput)
    assert.ok(page, 'the normal linker must retain the real setup solution output identity')
    const graph = collectHtmlArtifactPaths(output, { mainFiles: [page.file], followHtmlLinks: false }).paths
    const image = graph.find(file => /\.(png|svg)$/i.test(file) && !file.includes('site_libs/'))
    assert.ok(image)
    const framework = graph.find(file => file.includes('site_libs/') && /\.(?:js|css)$/.test(file))
    assert.ok(framework)
    store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
    store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'student-token' })
    store.upsertStudent({ id: 'other', courseId: 'course', displayName: 'Other', enrollmentToken: 'other-token' })
    store.registerInstructor({ courseId: 'course', displayName: 'Teacher', universityLogin: 'teacher', token: 'teacher-token' })
    const start = async serveCourseContent => {
      const app = express()
      app.locals.classroomStore = store
      app.use('/docs', canonicalizeDocsRequest)
      restrictCourseContent(app, { serveCourseContent, store, projectsDir: root })
      app.use('/docs', createClassroomOutputAssetGate({ store, projectsDir: root, resolvePrincipal: classroomPrincipal }))
      // The existing html-format early mount serves non-HTML output publicly
      // except for submission documents. The new handout gate must run first.
      app.use('/docs/:name', (req, res, next) => {
        if (req.path.slice(1).split('/').length < 2 || req.docsAsset.filePath.endsWith('.html') || store.documentAccess(req.params.name, null).restricted) return next()
        return express.static(join(root, req.params.name, 'output'))(req, res, next)
      })
      app.use('/docs/:name', (req, res, next) => requireClassroomDocumentReader(req, res, next, req.params.name, { solutionPages: req.classroomPrivateOutputPages || pages.map(page => page.file) }), requireClassroomDocumentAccess,
        (req, res, next) => express.static(join(root, req.params.name, 'output'))(req, res, next))
      // Controls prove the boundary is not a global API/shell deny.
      app.get('/api/auth/me', requireRead, (_req, res) => res.json({ presenter: true }))
      app.get('/static/test', (_req, res) => res.send('existing static mount'))
      app.get('/publication/test', (_req, res) => res.send('existing publication mount'))
      const server = app.listen(0, '127.0.0.1')
      servers.push(server)
      await new Promise(resolve => server.once('listening', resolve))
      return `http://127.0.0.1:${server.address().port}`
    }
    const on = await start(false)
    const off = await start(true)
    const operator = { authorization: 'Bearer operator-token' }
    const student = { cookie: 'tlda_classroom_token=student-token' }
    const teacher = { cookie: 'tlda_classroom_token=teacher-token' }
    const request = (base, file, headers = operator) => fetch(`${base}/docs/render/${file}`, { headers })
    for (const file of ['page-info.json', page.file, image]) {
      assert.equal((await request(off, file)).status, 200)
      assert.equal((await request(on, file)).status, 404)
    }
    for (const route of ['/static/test', '/publication/test']) {
      assert.equal((await fetch(off + route)).status, 200)
      assert.equal((await fetch(on + route)).status, 404)
    }
    assert.equal((await fetch(on + '/api/auth/me', { headers: operator })).status, 200)
    store.upsertAssignment({ id: 'assignment', courseId: 'course', title: 'Assignment', dueAt: '2030-01-01', solutionsDocKey: 'render', bookPageFile: page.file })
    assert.equal((await request(on, image, student)).status, 403)
    assert.equal((await request(on, image, operator)).status, 403, 'operator does not bypass solution entitlement')
    assert.equal((await request(on, image, teacher)).status, 200)
    for (const file of ['page-info.json', framework, image]) assert.ok([401, 403].includes((await request(on, file, {})).status), `anonymous private response: ${file}`)
    store.submit({ assignmentId: 'assignment', studentId: 'student', contentRef: 'private-upload' })
    for (const file of ['page-info.json', page.file, image]) assert.equal((await request(on, file, student)).status, 200)
    assert.equal((await request(on, framework, student)).status, 200)
    assert.equal((await request(on, framework, student)).headers.get('cache-control'), 'private, no-store')
    pages = await assemble(true)
    const ordinaryPage = pages.find(page => page.file === rendered.handoutOutput)
    assert.ok(ordinaryPage, 'use another actual rendered page to exercise a mixed document')
    assert.equal((await request(on, ordinaryPage.file, teacher)).status, 404, 'a solution doc key does not exempt its unrelated pages')
    assert.deepEqual((await (await request(on, 'page-info.json', teacher)).json()).map(page => page.file), [page.file])
    for (const file of ['document-manifest.json', 'source.qmd', 'history/shadow-1234567/old.html', '_combined.html']) {
      assert.equal((await request(on, file, teacher)).status, 404)
    }
    store.upsertAssignment({ ...store.getAssignment('assignment'), solutionsDocKey: 'separate-solution', sourceDocKey: 'render' })
    assert.equal((await request(on, page.file, teacher)).status, 404, 'source-only project is not a private exception')
    store.upsertAssignment({ ...store.getAssignment('assignment'), sourceDocKey: null, handoutDocKey: 'render' })
    await updateProject('render', { mainFile: rendered.handoutOutput, documentRoots: [{ path: rendered.handoutOutput, format: 'html' }] })
    pages = await assemble(true, rendered.handoutOutput)
    const handoutImage = collectHtmlArtifactPaths(output, { mainFiles: [ordinaryPage.file], renderDependenciesOnly: true }).paths.find(file => /\.(?:png|svg)$/.test(file) && !file.includes('site_libs/'))
    assert.ok(handoutImage)
    for (const file of ['page-info.json', ordinaryPage.file, handoutImage]) assert.equal((await request(on, file, student)).status, 200, 'recorded handout remains readable')
    assert.equal((await request(on, page.file, teacher)).status, 404, 'handout key does not exempt an unrelated solution page')
    assert.deepEqual((await (await request(on, 'page-info.json', student)).json()).map(page => page.file), [ordinaryPage.file])
    assert.equal((await request(off, handoutImage, {})).status, 200, 'the unchanged early asset mount is a positive control')
    assert.equal((await request(on, handoutImage, {})).status, 401, 'anonymous handout image is refused before the legacy public asset mount')
    assert.equal((await request(on, handoutImage, teacher)).status, 200)
    store.upsertAssignment({ id: 'ambiguous', courseId: 'course', title: 'Ambiguous handout', dueAt: '', handoutDocKey: 'render' })
    assert.equal((await request(on, ordinaryPage.file, teacher)).status, 404, 'shared assignment carrier is ambiguous')
    store.upsertAssignment({ ...store.getAssignment('ambiguous'), handoutDocKey: null })
    await updateProject('render', { documentRoots: [{ path: rendered.solutionOutput, format: 'html' }] })
    assert.equal((await request(on, ordinaryPage.file, teacher)).status, 404, 'conflicting root is refused')
    await updateProject('render', { mainFile: null })
    assert.equal((await request(on, ordinaryPage.file, teacher)).status, 404, 'missing main is refused')
    store.upsertAssignment({ ...store.getAssignment('assignment'), handoutDocKey: null })
    store.submit({ assignmentId: 'assignment', studentId: 'student', contentRef: 'render' })
    for (const file of ['page-info.json', page.file, image]) assert.equal((await request(on, file, student)).status, 200, 'owner can read private submission')
    assert.equal((await request(on, page.file, { cookie: 'tlda_classroom_token=other-token' })).status, 401)
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
    await closeProjectStore()
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
