import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { ClassroomStore } from './classroom-store.mjs'
import { privatePageCapturePolicy, privateExercisePreparationPolicy, privatePageIdentityHeaders } from './private-page-policy.mjs'
import { resolvePublishedAssetPath } from './site-lib-asset.mjs'
import { PRIVATE_PAGE_IDENTITY_HEADER, sameCaptureIdentity } from '../../shared/private-page-capture.mjs'

test('capture admission is the submission owner or an instructor of its course, despite ordinary peer access', t => {
  const store = new ClassroomStore(':memory:')
  t.after(() => store.db.close())
  store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
  for (const id of ['student', 'peer']) store.upsertStudent({ id, courseId: 'course', displayName: id, enrollmentToken: `${id}-token`, layerScope: 'common' })
  store.upsertAssignment({ id: 'homework', courseId: 'course', title: 'Homework', dueAt: '2026-10-01T00:00:00Z' })
  store.submit({ assignmentId: 'homework', studentId: 'student', contentRef: 'submitted' })
  store.registerInstructor({ courseId: 'course', displayName: 'Teacher', universityLogin: 'teacher', token: 'teacher-token' })
  store.upsertCourse({ id: 'other', title: 'Other', preferredName: 'Other Teacher' })
  store.registerInstructor({ courseId: 'other', displayName: 'Other Teacher', universityLogin: 'teacher', token: 'other-teacher-token' })
  const owner = { role: 'student', studentId: 'student', courseId: 'course', layerScope: 'common' }
  const peer = { ...owner, studentId: 'peer' }
  assert.equal(store.documentAccess('submitted', peer).allowed, true)
  const args = { store, principal: owner, parentOrigins: ['https://reader.example.test'], documentKey: 'submitted',
    file: 'answer.html', resolvedFile: 'answer.html', bytes: Buffer.from('the actual raw page'), pages: [{ file: 'answer.html' }] }
  const policy = privatePageCapturePolicy(args)
  const headers = privatePageIdentityHeaders(policy)
  assert.deepEqual(JSON.parse(headers[PRIVATE_PAGE_IDENTITY_HEADER]), policy.identity)
  assert.equal(headers['Access-Control-Expose-Headers'], PRIVATE_PAGE_IDENTITY_HEADER)
  assert.equal(headers['Cache-Control'], 'private, no-store')
  assert.deepEqual(privatePageIdentityHeaders(null), {})
  assert.deepEqual(policy.parentOrigins, args.parentOrigins)
  assert.deepEqual(policy.identity, { documentKey: 'submitted', file: 'answer.html', resolvedFile: 'answer.html',
    pageSha256: createHash('sha256').update(args.bytes).digest('hex'), build: null })
  assert.equal(privatePageCapturePolicy({ ...args, pages: [{ file: 'answer.html', build: { buildId: 'native-build' } }] }).identity.build.buildId, 'native-build')
  // An instructor of the submission's course is admitted to capture it, with the same identity.
  const instructor = { role: 'instructor', instructorId: 'course:teacher', courseId: 'course' }
  assert.deepEqual(privatePageCapturePolicy({ ...args, principal: instructor }), policy)
  store.upsertAssignment({ id: 'solution-control', courseId: 'course', title: 'Recorded solution', dueAt: '2026-10-01T00:00:00Z', solutionsDocKey: 'solutions', bookPageFile: 'answer.html' })
  const solutions = { ...args, documentKey: 'solutions', principal: instructor }
  assert.equal(privatePageCapturePolicy(solutions), null, 'Selection admission does not confer complete export')
  assert.equal(privateExercisePreparationPolicy(solutions).exerciseOnly, true)
  for (const principal of [owner, peer, null, { role: 'instructor', instructorId: 'other:teacher', courseId: 'other' }])
    assert.equal(privateExercisePreparationPolicy({ ...solutions, principal }), null)
  assert.equal(privateExercisePreparationPolicy({ ...solutions, file: 'another.html', pages: [{ file: 'another.html' }] }), null)
  for (const patch of [{ principal: peer },
    // Not an instructor of this course: no instructor id, an instructor of another course,
    // an inactive row, anonymous, and a missing principal.
    { principal: { role: 'instructor', courseId: 'course' } },
    { principal: { role: 'instructor', instructorId: 'other:teacher', courseId: 'other' } },
    { principal: { role: 'instructor', instructorId: 'course:nobody', courseId: 'course' } },
    { principal: { role: 'anonymous' } }, { principal: null }, { principal: undefined },
    { principal: { ...owner, courseId: 'other' } }, { parentOrigins: [] }, { documentKey: 'other-document' },
    { pages: null }, { pages: [] }, { file: 'not-declared.html' }, { file: 'answer.svg', pages: [{ file: 'answer.svg' }] }]) {
    assert.equal(privatePageCapturePolicy({ ...args, ...patch }), null, JSON.stringify(patch))
  }
})

// Execute the actual caller expression without importing unified-server, which
// starts the application. This checks path/identity calculation, not PDF delivery.
test('HTML capture caller preserves logical page and native build through output symlinks', async t => {
  const source = await fs.promises.readFile(new URL('../unified-server.mjs', import.meta.url), 'utf8')
  const calls = [...source.matchAll(/capturePolicy = (privatePageCapturePolicy\(\{[\s\S]*?\}\))/g)]
  assert.equal(calls.length, 1, 'must exercise the single HTML capture admission call')
  const evaluateCaller = new (async function () {}).constructor(
    'privatePageCapturePolicy', 'fs', 'relative', 'sep', 'classroomStore', 'capturePrincipal',
    'parentOrigins', 'name', 'servedFilePath', 'outputRoot', 'solutionsPath', 'projectPath', 'rawPage', 'pages',
    `return ${calls[0][1]}`)
  const store = new ClassroomStore(':memory:')
  t.after(() => store.db.close())
  store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
  store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'token', layerScope: 'common' })
  store.upsertAssignment({ id: 'homework', courseId: 'course', title: 'Homework', dueAt: '2026-10-01T00:00:00Z' })
  store.submit({ assignmentId: 'homework', studentId: 'student', contentRef: 'submitted' })
  const principal = { role: 'student', studentId: 'student', courseId: 'course' }
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(join(tmpdir(), 'capture-output-')))
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }))
  const canonicalOutput = join(root, 'persist', 'output')
  const linkedOutput = join(root, 'output')
  await fs.promises.mkdir(join(canonicalOutput, 'homework'), { recursive: true })
  await fs.promises.symlink(canonicalOutput, linkedOutput, 'dir')
  const file = 'homework/answer.html'
  const variant = 'homework/answer-solutions.html'
  const bytes = Buffer.from('<p>Submitted answer</p>')
  const build = { buildId: 'native-build', sourceRevision: 'source-revision', retainedAt: '2026-10-01T00:00:00Z' }
  const pages = [{ file, build }, { file: variant, build: { ...build, buildId: 'native-solutions-build' } }]
  await fs.promises.writeFile(join(canonicalOutput, file), bytes)
  await fs.promises.writeFile(join(canonicalOutput, variant), bytes)
  for (const [kind, outputRoot] of [['direct', canonicalOutput], ['symlink', linkedOutput]]) {
    for (const solutions of [false, true]) {
      await t.test(`${kind} output, ${solutions ? 'solutions variant' : 'submitted page'}`, async () => {
        const projectPath = await resolvePublishedAssetPath(outputRoot, file)
        const solutionsPath = solutions ? await resolvePublishedAssetPath(outputRoot, variant) : null
        const policy = await evaluateCaller(privatePageCapturePolicy, fs, relative, sep, store, principal,
          ['https://reader.example.test'], 'submitted', file, outputRoot, solutionsPath, projectPath, bytes, pages)
        const resolvedFile = solutions ? variant : file
        const expected = { documentKey: 'submitted', file, resolvedFile,
          pageSha256: createHash('sha256').update(bytes).digest('hex'),
          build: pages.find(page => page.file === resolvedFile).build }
        assert.deepEqual(policy.identity, expected)
        assert.equal(sameCaptureIdentity(policy.identity, expected), true)
        assert.equal(sameCaptureIdentity(policy.identity, { ...expected, pageSha256: '0'.repeat(64) }), false)
        assert.equal(sameCaptureIdentity(policy.identity, { ...expected, build: { ...expected.build, buildId: 'wrong-build' } }), false)
      })
    }
  }
})
