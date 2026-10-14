import assert from 'node:assert/strict'
import test from 'node:test'
import { shouldLoadClassroomManifest } from '../src/classroom/useClassroomManifest'
import { shouldResolveDocumentLayerIdentity } from '../src/classroom/classroomSurface'

test('a classroom student project still loads its course manifest', () => {
  const params = new URLSearchParams({ project: 'course-book' })
  assert.equal(shouldLoadClassroomManifest(params, true), true)
})

test('only classroom documents resolve document-layer identity', () => {
  assert.equal(shouldResolveDocumentLayerIdentity(new URLSearchParams()), false)
  assert.equal(shouldResolveDocumentLayerIdentity(new URLSearchParams({ course: 'course' })), true)
})
