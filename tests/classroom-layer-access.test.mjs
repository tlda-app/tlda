import test from 'node:test'
import assert from 'node:assert/strict'
import { layerAccess, enumerateMayRead } from '../shared/classroom-layer-access.mjs'

// The picker's permission half, over the {owner, group, offerable, draftState}
// registry shape agreed with marking-v2.
//
// Every refusal sits next to the grant it must not catch: a filter that denies
// everything passes every deny test and breaks the product, and from inside a
// deny suite that reads as success.
//
// NOTE next to the result: token gating is off on the testing box, so every
// caller there resolves to instructor and this filter is inert. These cases run
// over synthetic student principals, which exercise the filter regardless of
// what the box resolves — but a green run on testing alone proves nothing
// about the deployed surface. Beat 9 of the shoot (a student's picker showing
// only what they may read) is the proof.

const COURSE = 'qtm285'
const GROUP = `instructors:${COURSE}`
const ADA = 'qtm285:ada'
const BO = 'qtm285:bo'

const ada = { role: 'student', studentId: ADA }
const bo = { role: 'student', studentId: BO }
const prof = { role: 'instructor', instructorId: `${COURSE}:prof` }

// marking-v2's registration, per the agreement: owner is the student whose
// submission the layer hangs off (never the instructor who drew on it), group
// is the submission's group, offerable true, draftState matching the room each
// reader is actually bound to.
const adaOpen = { owner: ADA, group: GROUP, offerable: true, draftState: 'open' }
const adaDraftInstructorView = { owner: ADA, group: GROUP, offerable: true, draftState: 'draft' }
const adaReturnedStudentView = { owner: ADA, group: GROUP, offerable: true, draftState: 'returned' }
const plumbing = { owner: ADA, group: GROUP, offerable: false, draftState: 'open' }

test('the owner reads and writes their own open layer', () => {
  assert.equal(layerAccess({ principal: ada, record: adaOpen }), 'write')
})

test("a classmate is refused another student's open layer", () => {
  assert.equal(layerAccess({ principal: bo, record: adaOpen }), 'deny')
})

test('an instructor member reads but does not write a student layer', () => {
  assert.equal(layerAccess({ principal: prof, isInstructorMember: true, record: adaOpen }), 'read')
})

test('nobody with no identity reads nothing private', () => {
  assert.equal(layerAccess({ principal: null, record: adaOpen }), 'deny')
})

test('plumbing never reaches the picker, even for the owner', () => {
  assert.equal(layerAccess({ principal: ada, record: plumbing }), 'deny')
  assert.equal(layerAccess({ principal: prof, isInstructorMember: true, record: plumbing }), 'deny')
})

test('a draft is refused to its own owner — the one that withholds marks', () => {
  assert.equal(layerAccess({ principal: ada, record: adaDraftInstructorView }), 'deny')
})

test('a draft is refused to a classmate and to nobody', () => {
  assert.equal(layerAccess({ principal: bo, record: adaDraftInstructorView }), 'deny')
  assert.equal(layerAccess({ principal: null, record: adaDraftInstructorView }), 'deny')
})

test('an instructor member writes the draft — or withholding is just a lock', () => {
  assert.equal(layerAccess({ principal: prof, isInstructorMember: true, record: adaDraftInstructorView }), 'write')
})

test('a returned layer admits its owner read-only, and nobody else', () => {
  assert.equal(layerAccess({ principal: ada, record: adaReturnedStudentView }), 'read')
  assert.equal(layerAccess({ principal: bo, record: adaReturnedStudentView }), 'deny')
  assert.equal(layerAccess({ principal: null, record: adaReturnedStudentView }), 'deny')
})

test('the picker lists the owner plus the group, and nothing else', () => {
  const registry = [
    { owner: ADA, group: GROUP, offerable: true, draftState: 'open' },
    { owner: BO, group: GROUP, offerable: true, draftState: 'open' },
    plumbing,
  ]
  const adaSees = enumerateMayRead({ principal: ada, registry })
  assert.equal(adaSees.length, 1)
  assert.equal(adaSees[0].owner, ADA)
  const profSees = enumerateMayRead({ principal: prof, isInstructorMember: true, registry })
  assert.equal(profSees.length, 2)
  const anonSees = enumerateMayRead({ principal: null, registry })
  assert.equal(anonSees.length, 0)
})
