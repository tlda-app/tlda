import assert from 'node:assert/strict'
import test from 'node:test'
import { shouldResolveDocumentLayerIdentity } from '../src/classroom/classroomSurface'

test('only classroom documents resolve document-layer identity', () => {
  assert.equal(shouldResolveDocumentLayerIdentity(new URLSearchParams()), false)
  assert.equal(shouldResolveDocumentLayerIdentity(new URLSearchParams({ course: 'course' })), true)
})
