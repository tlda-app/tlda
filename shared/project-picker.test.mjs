import test from 'node:test'
import assert from 'node:assert/strict'
import { bookPickerRows, currentProjectFirst, nearestEnclosingProjects, projectPickerRows, duplicateProjectTitles } from './project-picker.mjs'

test('a current project leads with its children, keeping other branches and missing-project order intact', () => {
  const rows = projectPickerRows(['book', 'chapter', 'section', 'sibling', 'other'], { chapter: 'book', section: 'chapter', sibling: 'book' })
  assert.deepEqual(currentProjectFirst(rows, 'chapter'), [
    { project: 'chapter', depth: 0 }, { project: 'section', depth: 1 },
    { project: 'book', depth: 0 }, { project: 'sibling', depth: 1 }, { project: 'other', depth: 0 },
  ])
  assert.equal(currentProjectFirst(rows, ''), rows)
  assert.equal(currentProjectFirst(rows, 'missing'), rows)
})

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

test('the primary book leads the picker and its items follow the manifest, not the alphabet', () => {
  // Alphabetically 'aardvark-chapter' precedes 'zebra-chapter'; the manifest
  // declares the other order, and the manifest is the order someone picking a
  // chapter is reading.
  const projects = ['aardvark-chapter', 'junk-copy', 'qtm285-book', 'zebra-chapter']
  // The chapters' checkouts sit under the book's, so the directory rule alone
  // would nest them one level under it in alphabetical order.
  const parents = { 'aardvark-chapter': 'qtm285-book', 'zebra-chapter': 'qtm285-book' }
  const collections = [{
    owner: 'qtm285-book',
    primary: true,
    members: [
      { name: 'zebra-chapter', state: 'linked' },
      { name: 'aardvark-chapter', state: 'linked' },
      { name: 'never-linked', state: 'no-project' },
    ],
  }]
  assert.deepEqual(bookPickerRows(projects, parents, collections), [
    { project: 'qtm285-book', depth: 0 },
    { project: 'zebra-chapter', depth: 1 },
    { project: 'aardvark-chapter', depth: 1 },
    { project: 'junk-copy', depth: 0 },
  ])
  // A member with no project of its own cannot be minted into, so it is not a row.
  assert.ok(!bookPickerRows(projects, parents, collections).some(row => row.project === 'never-linked'))
  // Search keeps the book above its hit, the same way the directory rule does.
  assert.deepEqual(bookPickerRows(projects, parents, collections, name => name === 'aardvark-chapter'), [
    { project: 'qtm285-book', depth: 0 },
    { project: 'aardvark-chapter', depth: 1 },
  ])
})

test('with no primary book nothing is reordered, because nothing says which book is live', () => {
  const projects = ['chapter', 'course', 'stale-carrier']
  const parents = { chapter: 'course' }
  // Two carriers both claiming the book: neither is primary, so the directory
  // rule stands and the picker is exactly what it was before books existed.
  const collections = [
    { owner: 'course', members: [{ name: 'chapter', state: 'linked' }] },
    { owner: 'stale-carrier', members: [{ name: 'chapter', state: 'linked' }] },
  ]
  assert.deepEqual(bookPickerRows(projects, parents, collections), projectPickerRows(projects, parents))
  assert.deepEqual(bookPickerRows(projects, parents, []), projectPickerRows(projects, parents))
  assert.deepEqual(bookPickerRows(projects, parents, undefined), projectPickerRows(projects, parents))
})

test('duplicate titles show distinct project names without relabeling unique titles', () => {
  assert.deepEqual([...duplicateProjectTitles([
    { name: 'old', title: 'Course' }, { name: 'live', title: 'Course' },
    { name: 'live', title: 'Course' }, { name: 'chapter', title: 'Chapter' },
  ])], ['Course'])
})

test('a primary book whose own project is gone still orders its items', () => {
  // The carrier can be a project the picker cannot offer — it may be archived
  // or filtered away. Its items must not vanish with it, and must still follow
  // the book's manifest order rather than falling back to alphabetical order.
  const projects = ['chapter-two', 'chapter-one']
  const collections = [{
    owner: 'absent-carrier',
    primary: true,
    members: [{ name: 'chapter-one', state: 'linked' }, { name: 'chapter-two', state: 'linked' }],
  }]
  assert.deepEqual(bookPickerRows(projects, {}, collections), [
    { project: 'chapter-one', depth: 0 },
    { project: 'chapter-two', depth: 0 },
  ])
  // When an enclosing parent remains in the picker while the book carrier is
  // filtered out, the book's items stay nested under that parent in book order.
  assert.deepEqual(bookPickerRows(['chapter-two', 'course', 'chapter-one'], {
    'chapter-one': 'course',
    'chapter-two': 'course',
  }, collections), [
    { project: 'course', depth: 0 },
    { project: 'chapter-one', depth: 1 },
    { project: 'chapter-two', depth: 1 },
  ])
})
