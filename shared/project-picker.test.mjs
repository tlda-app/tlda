import test from 'node:test'
import assert from 'node:assert/strict'
import { nearestEnclosingProjects, projectPickerRows } from './project-picker.mjs'

test('directory parents use the nearest bound ancestor, never a name or path prefix', () => {
  const bindings = [
    { project: 'course', sourceDir: '/work/course/' },
    { project: 'chapter', sourceDir: '/work/course/_projects/chapter' },
    { project: 'nested', sourceDir: '/work/course/_projects/chapter/notes' },
    { project: 'outside', sourceDir: '/work/course-copy/chapter' },
    { project: 'unbound' },
  ]
  assert.deepEqual(Object.fromEntries(nearestEnclosingProjects(bindings)), {
    course: [], chapter: ['course'], nested: ['chapter'], outside: [],
  })
})

test('equally near bound directories are reported without inventing a winner', () => {
  assert.deepEqual(nearestEnclosingProjects([
    { project: 'one', sourceDir: '/work/course' },
    { project: 'two', sourceDir: '/work/course' },
    { project: 'child', sourceDir: '/work/course/child' },
  ]).get('child'), ['one', 'two'])
})

test('both pickers can use the same ordered IDs and keep search context', () => {
  const projects = ['nested', 'outside', 'chapter', 'course']
  const parents = { nested: 'chapter', chapter: 'course' }
  assert.deepEqual(projectPickerRows(projects, parents), [
    { project: 'outside', depth: 0 },
    { project: 'course', depth: 0 },
    { project: 'chapter', depth: 1 },
    { project: 'nested', depth: 2 },
  ])
  assert.deepEqual(projectPickerRows(projects, parents, name => name === 'nested'), [
    { project: 'course', depth: 0 },
    { project: 'chapter', depth: 1 },
    { project: 'nested', depth: 2 },
  ])
  assert.deepEqual(projectPickerRows(['chapter'], parents), [{ project: 'chapter', depth: 0 }])
})
