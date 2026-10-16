import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { ClassroomStore } from './classroom-store.mjs'
import { privatePageCapturePolicy } from './private-page-policy.mjs'

test('capture admission requires the actual submission owner despite ordinary peer access', t => {
  const store = new ClassroomStore(':memory:')
  t.after(() => store.db.close())
  store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
  for (const id of ['student', 'peer']) store.upsertStudent({ id, courseId: 'course', displayName: id, enrollmentToken: `${id}-token`, layerScope: 'common' })
  store.upsertAssignment({ id: 'homework', courseId: 'course', title: 'Homework', dueAt: '2026-10-01T00:00:00Z' })
  store.submit({ assignmentId: 'homework', studentId: 'student', contentRef: 'submitted' })
  const owner = { role: 'student', studentId: 'student', courseId: 'course', layerScope: 'common' }
  const peer = { ...owner, studentId: 'peer' }
  assert.equal(store.documentAccess('submitted', peer).allowed, true)
  const args = { store, principal: owner, parentOrigins: ['https://reader.example.test'], documentKey: 'submitted',
    file: 'answer.html', resolvedFile: 'answer.html', bytes: Buffer.from('the actual raw page'), pages: [{ file: 'answer.html' }] }
  const policy = privatePageCapturePolicy(args)
  assert.deepEqual(policy.parentOrigins, args.parentOrigins)
  assert.deepEqual(policy.identity, { documentKey: 'submitted', file: 'answer.html', resolvedFile: 'answer.html',
    pageSha256: createHash('sha256').update(args.bytes).digest('hex'), build: null })
  assert.equal(privatePageCapturePolicy({ ...args, pages: [{ file: 'answer.html', build: { buildId: 'native-build' } }] }).identity.build.buildId, 'native-build')
  for (const patch of [{ principal: peer }, { principal: { role: 'instructor', courseId: 'course' } },
    { principal: { ...owner, courseId: 'other' } }, { parentOrigins: [] }, { documentKey: 'other-document' },
    { pages: null }, { pages: [] }, { file: 'not-declared.html' }, { file: 'answer.svg', pages: [{ file: 'answer.svg' }] }]) {
    assert.equal(privatePageCapturePolicy({ ...args, ...patch }), null, JSON.stringify(patch))
  }
})
