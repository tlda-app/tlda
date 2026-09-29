import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { shouldSuppressFleetGuide } from '../src/classroom/classroomSurface.ts'

test('the fleet guide is suppressed on every classroom document route', () => {
  // The student book route. FleetHUD is already unmounted there; this is the backstop.
  assert.equal(shouldSuppressFleetGuide('?course=qtm285'), true)
  // The student's returned-homework surface. TocTab's link never carries
  // ?course= and the gradebook's "Open your work" link deletes it, so without
  // this the guide auto-starts here for every fresh identity — the case Skip
  // raised on 2026-09-28.
  assert.equal(shouldSuppressFleetGuide('?workspace=classroom-work&assignment=hw1'), true)
  assert.equal(shouldSuppressFleetGuide('?workspace=classroom-work&assignment=hw1&student=ada'), true)
  // Instructor marking surfaces.
  assert.equal(shouldSuppressFleetGuide('?workspace=classroom-problems&assignment=hw1'), true)
  assert.equal(
    shouldSuppressFleetGuide('?project=hw1-ada&compareDoc=hw1-sol&markingCourse=qtm285&markingAssignment=hw1&markingStudent=ada'),
    true,
  )
  assert.equal(shouldSuppressFleetGuide('?project=hw1-ada&markingCourse=qtm285'), true)
  // The comparison workspace mounts no editor; it rides the same workspace set.
  assert.equal(shouldSuppressFleetGuide('?workspace=classroom-comparison&course=qtm285&assignment=hw1'), true)
})

test('the fleet guide still runs on workshop routes', () => {
  assert.equal(shouldSuppressFleetGuide('?project=some-paper'), false)
  assert.equal(shouldSuppressFleetGuide(''), false)
  // Non-document classroom workspaces are outside the set. No editor mounts
  // there, so no guide either way; the set stays the document-bearing three.
  assert.equal(shouldSuppressFleetGuide('?workspace=classroom-gradebook'), false)
  assert.equal(shouldSuppressFleetGuide('?workspace=classroom-register'), false)
})

test("FleetHUD's guide activation consults the classroom suppression", () => {
  const hud = readFileSync(new URL('../src/overlays/FleetHUD.tsx', import.meta.url), 'utf8')
  assert.match(hud, /import \{ shouldSuppressFleetGuide \} from '\.\.\/classroom\/classroomSurface'/)
  assert.match(hud, /if \(shouldSuppressFleetGuide\(\)\) \{\s*setGuideActive\(false\)/)
})
