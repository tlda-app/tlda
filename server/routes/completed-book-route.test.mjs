import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// Completion and Edit await the owning daemon. Anything that changes while that
// RPC is outstanding (the item's accepted source, the primary book's membership,
// or the completion record itself) must refuse the metadata write rather than
// commit a decision audited against the earlier state.
test('completed-book completion and Edit revalidate their starting state after the daemon await', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-completed-book-route-'))
  const previous = { config: process.env.TLDA_CONFIG_DIR, binding: process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH }
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config', 'server.yaml'), 'primaryBook: index\n')
  process.env.TLDA_CONFIG_DIR = join(root, 'config')
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(root, 'bindings.json')
  writeFileSync(process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH, JSON.stringify({ bindings: { index: { project: 'index' }, member: { project: 'member' }, homework: { project: 'homework' }, unpaged: { project: 'unpaged' } } }))
  // The configuration directory is read when these modules load.
  const { default: projectRoutes } = await import('./projects.mjs')
  const store = await import('../lib/project-store.mjs')
  const { buildTreeMessageBody } = await import('../../shared/build-tree-trailers.mjs')
  const { createDocumentManifest, writeDocumentManifest } = await import('../lib/document-manifest.mjs')
  const { withBuildAdmissionsHeld } = await import('../lib/build-dispatch.mjs')
  const { onGlobalEvent } = await import('../lib/sync-rooms.mjs')
  const announced = []
  t.after(onGlobalEvent(event => { if (event.type === 'project-changed') announced.push(event.name) }))

  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await store.closeProjectStore()
    for (const [name, value] of [['TLDA_CONFIG_DIR', previous.config], ['TLDA_SOURCE_BINDING_REGISTRY_PATH', previous.binding]]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  await store.initProjectStore(join(root, 'projects'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/projects`

  store.createProject({ name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  store.createProject({ name: 'member', documentRoots: [{ path: 'chapters/member.qmd', format: 'qmd' }] })
  const bookStore = await store.sourceLifecycleStore('index')
  const bookGit = await bookStore.gitRepository()
  let bookSeq = 0
  const acceptBook = async chapters => {
    const files = [{ path: '_quarto.yml', content: `project:\n  type: book\nbook:\n  chapters: [${chapters.join(', ')}]\n` },
      { path: 'index.qmd', content: '# Index' }]
    const tree = await bookGit.acceptRevision({ project: 'index', files, message: `build inputs ${bookSeq}` })
    const carrier = await bookGit.acceptRevision({ project: 'index', parent: tree, files, message: buildTreeMessageBody(tree) })
    bookStore.recordRevisionAdmission('index', carrier, ++bookSeq)
    return carrier
  }
  const memberStore = await store.sourceLifecycleStore('member')
  const memberGit = await memberStore.gitRepository()
  let memberSeq = 0
  const acceptMember = async text => {
    const revision = await memberGit.acceptRevision({ project: 'member', files: [{ path: 'chapters/member.qmd', content: `# Member\n${text}\n` }], message: text })
    memberStore.recordRevisionAdmission('member', revision, ++memberSeq)
    return revision
  }
  await acceptBook(['index.qmd', 'chapters/member.qmd'])
  const firstMember = await acceptMember('first')
  const out = store.outputDir('member')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'member.html'), '<h1>Retained member</h1>')
  writeDocumentManifest(out, createDocumentManifest({ format: 'qmd', mainFile: 'chapters/member.qmd' },
    [{ file: 'member.html', width: 1041, height: 1000, source: { file: 'chapters/member.qmd' } }],
    { view: { kind: 'html-pages', capabilities: { presentation: true, sourceMapping: true, searchableText: true } } }))

  // Each daemon reply can run a concurrent change before it resolves.
  const requests = []
  let during = null
  app.locals.sendProjectSourceDaemon = async (name, operation, params) => {
    requests.push({ name, operation, params })
    if (during) { const change = during; during = null; await change() }
    if (operation === 'project-book-completion') {
      return { book: params.book, branch: `tlda/${name}`, revision: params.acceptedRevision, courseBindingId: 'binding-course' }
    }
    if (operation === 'project-book-completion-close') {
      return { ok: true, project: name, closedSourceDir: '/course/_projects/member', branch: params.completedBook.branch }
    }
    if (operation === 'project-book-edit') {
      return { project: params.itemProject, workBranch: { ok: true }, branch: params.completedBook.branch, sourceDir: '/course/_projects/member' }
    }
    throw new Error(`unexpected daemon operation ${operation}`)
  }
  const complete = () => fetch(`${base}/member/archive`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: true, completeBook: true }),
  })
  const edit = () => fetch(`${base}/member/edit`, { method: 'POST' })
  const record = async () => store.readProject('member')

  const original = await record()
  writeFileSync(join(root, 'config', 'daemon.yaml'), `machineId: test\nenvironments:\n  default: test\n  values:\n    test:\n      database: http://127.0.0.1:${server.address().port}\n      store: http://127.0.0.1:${server.address().port}\n      licenseKey: ""\n`)
  const merged = await promisify(execFile)(process.execPath, [new URL('../../cli/tlda.mjs', import.meta.url).pathname,
    'project', 'merge-main', 'member', '--server', `http://127.0.0.1:${server.address().port}`, '--token', 'test-token'],
  { env: { ...process.env, TLDA_ENV: 'test' } })
  assert.match(merged.stdout, /Merged member into index main; project remains open/)
  assert.deepEqual(await record(), original, 'merge preserves the active project metadata')
  assert.deepEqual(requests.map(request => request.operation), ['project-book-completion'], 'merge never closes the worktree')
  assert.equal(requests[0].params.mergeIntoMain, true)
  requests.length = 0

  // A chapter of the book still needs its retained page to complete: the
  // non-member rule below does not reach a member.
  store.createProject({ name: 'unpaged', documentRoots: [{ path: 'chapters/unpaged.qmd', format: 'qmd' }] })
  await acceptBook(['index.qmd', 'chapters/member.qmd', 'chapters/unpaged.qmd'])
  let unpagedResponse = await fetch(`${base}/unpaged/archive`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: true, completeBook: true }),
  })
  assert.equal(unpagedResponse.status, 409)
  assert.match((await unpagedResponse.json()).error, /unpaged: completion requires a current active primary-book item with its own retained page/)
  assert.deepEqual(requests, [], 'a member without its page never reaches the daemon')
  await acceptBook(['index.qmd', 'chapters/member.qmd'])

  // A homework is an item of the course but not a chapter of its book. It merges
  // into course main like a chapter, and completes and reopens through the same
  // routes: the same daemon audit and close, with no book page to retain. Its
  // own output stays where completion found it.
  store.createProject({ name: 'homework', documentRoots: [{ path: 'homework/homework.qmd', format: 'qmd' }] })
  const homeworkStore = await store.sourceLifecycleStore('homework')
  const homeworkRevision = await (await homeworkStore.gitRepository()).acceptRevision({ project: 'homework',
    files: [{ path: 'homework/homework.qmd', content: '# Homework\n' }], message: 'homework' })
  homeworkStore.recordRevisionAdmission('homework', homeworkRevision, 1)
  const homeworkOut = store.outputDir('homework')
  mkdirSync(homeworkOut, { recursive: true })
  writeFileSync(join(homeworkOut, 'homework.html'), '<h1>Homework page</h1>')
  const homeworkBefore = await store.readProject('homework')
  let homeworkResponse = await fetch(`${base}/homework/merge-book`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(homeworkResponse.status, 200, JSON.stringify(await homeworkResponse.clone().json()))
  assert.equal((await homeworkResponse.json()).mergedBook.book, 'index')
  assert.deepEqual(requests.map(request => [request.name, request.operation, request.params.mergeIntoMain, request.params.acceptedRevision]),
    [['homework', 'project-book-completion', true, homeworkRevision]])
  assert.deepEqual(await store.readProject('homework'), homeworkBefore, 'merge keeps the homework active and unchanged')
  requests.length = 0
  const completeHomework = () => fetch(`${base}/homework/archive`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: true, completeBook: true }),
  })

  // The daemon's audit refusing (here, a branch not yet in main) leaves it active.
  during = () => { throw new Error('homework: item branch tlda/homework at 1234567 has not been merged into course main') }
  homeworkResponse = await completeHomework()
  assert.equal(homeworkResponse.status, 409)
  assert.match((await homeworkResponse.json()).error, /has not been merged into course main/)
  assert.deepEqual(requests.map(request => request.operation), ['project-book-completion'], 'a refused audit is never followed by a close')
  assert.equal(!!(await store.readProject('homework')).archived, false)
  requests.length = 0

  homeworkResponse = await completeHomework()
  assert.equal(homeworkResponse.status, 200, JSON.stringify(await homeworkResponse.clone().json()))
  const homeworkCompleted = (await homeworkResponse.json()).completedBook
  assert.equal(homeworkCompleted.book, 'index')
  assert.equal(homeworkCompleted.branch, 'tlda/homework')
  assert.deepEqual(requests.map(request => [request.operation, request.params.mergeIntoMain ?? null]),
    [['project-book-completion', null], ['project-book-completion-close', null]])
  assert.equal((await store.readProject('homework')).archived, true)
  assert.deepEqual((await store.readProject('homework')).completedBook, homeworkCompleted)
  assert.ok(existsSync(join(homeworkOut, 'homework.html')), 'completion leaves the homework\'s own page in its output')
  requests.length = 0

  homeworkResponse = await fetch(`${base}/homework/edit`, { method: 'POST' })
  assert.equal(homeworkResponse.status, 200, JSON.stringify(await homeworkResponse.clone().json()))
  assert.deepEqual(requests.map(request => [request.operation, request.params.itemProject]), [['project-book-edit', 'homework']])
  assert.equal(!!(await store.readProject('homework')).archived, false)
  assert.equal((await store.readProject('homework')).completedBook ?? null, null)
  requests.length = 0
  announced.length = 0

  // A newer accepted item revision during the completion audit refuses.
  during = () => acceptMember('second')
  let response = await complete()
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /accepted source or primary membership changed/)
  assert.equal(requests.at(-1).params.acceptedRevision, firstMember)
  assert.equal(!!(await record()).archived, false)
  assert.equal((await record()).completedBook ?? null, null)

  // A changed primary-book manifest during the completion audit refuses.
  during = () => acceptBook(['chapters/member.qmd', 'index.qmd'])
  response = await complete()
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /accepted source or primary membership changed/)
  assert.equal(!!(await record()).archived, false)

  // An admission already in the build queue's chain when the final write is
  // reached lands first, and the write sees its new head. Released only after
  // the daemon replies, so the earlier membership recheck still passes.
  let admission = null
  during = async () => {
    admission = withBuildAdmissionsHeld(async () => {
      await new Promise(resolve => setTimeout(resolve, 200))
      await acceptMember('admitted during the final write')
    })
  }
  response = await complete()
  await admission
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /accepted source changed for member while its book action was pending/)
  assert.equal(!!(await record()).archived, false)
  assert.deepEqual(announced, [], 'refused completions announce nothing')

  // Without a concurrent change, completion records the audited identity.
  response = await complete()
  assert.equal(response.status, 200)
  const completed = (await response.json()).completedBook
  assert.equal(completed.book, 'index')
  assert.equal(typeof completed.id, 'string')
  assert.deepEqual((await record()).completedBook, completed)
  assert.equal((await record()).archived, true)
  assert.deepEqual(announced, ['member'])

  // A completed item leaves only through Edit: ordinary Archive/Unarchive and
  // star-to-unarchive refuse and keep the completion record.
  const patch = (route, body) => fetch(`${base}/member/${route}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  for (const [route, body] of [['archive', { archived: false }], ['archive', { archived: true }], ['star', { starred: true }]]) {
    response = await patch(route, body)
    assert.equal(response.status, 409, `${route} ${JSON.stringify(body)}`)
    assert.match((await response.json()).error, /completed book item; use Edit/)
    assert.deepEqual((await record()).completedBook, completed)
    assert.equal((await record()).archived, true)
  }
  response = await patch('star', { starred: false })
  assert.equal(response.status, 200, 'unstarring does not unarchive, so it is allowed')
  assert.equal((await record()).archived, true)
  assert.deepEqual(announced, ['member'], 'refused ordinary routes announce nothing')

  // A completion record replaced while Edit's link is outstanding is preserved;
  // the prepared checkout is reported rather than silently attached.
  const replaced = { ...completed, id: 'replaced-during-edit' }
  during = () => store.updateProject('member', { completedBook: replaced })
  response = await edit()
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /checkout \/course\/_projects\/member on tlda\/member was prepared and retained.*completedBook changed/)
  assert.deepEqual((await record()).completedBook, replaced)
  assert.equal((await record()).archived, true)

  // A changed primary-book manifest during Edit's link also refuses.
  during = () => acceptBook(['index.qmd', 'chapters/member.qmd', 'chapters/later.qmd'])
  response = await edit()
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /prepared and retained.*accepted source or primary membership changed/)
  assert.deepEqual((await record()).completedBook, replaced)

  // Without a concurrent change, Edit returns the item to active work.
  response = await edit()
  assert.equal(response.status, 200)
  assert.equal((await response.json()).sourceDir, '/course/_projects/member')
  assert.equal(!!(await record()).archived, false)
  assert.equal((await record()).completedBook ?? null, null)
  assert.deepEqual(announced, ['member', 'member'])

  // The item is ordinary again, so ordinary Archive works and stays silent.
  response = await patch('archive', { archived: true })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, archived: true })
  response = await patch('archive', { archived: false })
  assert.equal(response.status, 200)
  assert.deepEqual(announced, ['member', 'member'], 'ordinary Archive emits no project-changed, as on main')
})
