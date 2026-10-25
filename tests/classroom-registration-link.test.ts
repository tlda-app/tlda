import assert from 'node:assert/strict'
import test from 'node:test'
import { classroomRegistrationHref } from '../src/classroom/classroomRegistrationLink'

test('content-off registration continues to the configured publication without credentials', () => {
  const href = classroomRegistrationHref('https://backend.example/?workspace=classroom-register&project=course&course=class&token=operator&classroomToken=student', 'course', 'student', 'https://course.example/published/')
  assert.equal(href, 'https://course.example/published/')
  assert.equal(new URL(href).search, '')
})

test('registration keeps the existing store destination when the setting is off', () => {
  assert.equal(classroomRegistrationHref('https://backend.example/?workspace=classroom-register&course=class', 'handout', 'student'),
    'https://backend.example/?course=class&project=handout&classroomToken=student')
})
