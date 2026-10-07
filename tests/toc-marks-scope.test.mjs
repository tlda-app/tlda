import assert from 'node:assert/strict'
import test from 'node:test'
import { tocMarksKeyForRow, tocMarksProjects } from '../src/panels/tocRowState.ts'

test('derived book fetches every member, not the owner', () => {
  assert.deepEqual(
    tocMarksProjects({ derived: true, memberKeys: ['a', 'b'], tocProjectName: 'a' }),
    ['a', 'b'],
  )
})

test('derived book with no resolved members fetches nothing', () => {
  assert.deepEqual(
    tocMarksProjects({ derived: true, memberKeys: [], tocProjectName: undefined }),
    [],
  )
})

test('legacy book fetches the owner alone', () => {
  assert.deepEqual(
    tocMarksProjects({ derived: false, memberKeys: ['a', 'b'], tocProjectName: 'owner' }),
    ['owner'],
  )
})

test('standalone document fetches itself alone', () => {
  assert.deepEqual(
    tocMarksProjects({ derived: undefined, memberKeys: [], tocProjectName: 'doc' }),
    ['doc'],
  )
})

test('no project, no fetch', () => {
  assert.deepEqual(
    tocMarksProjects({ derived: undefined, memberKeys: [], tocProjectName: undefined }),
    [],
  )
})

test('derived rows read their own member', () => {
  assert.equal(
    tocMarksKeyForRow({ derived: true, targetFile: 'b', tocProjectName: 'a' }),
    'b',
  )
})

test('derived row with no member reads nothing, never another member', () => {
  assert.equal(
    tocMarksKeyForRow({ derived: true, targetFile: null, tocProjectName: 'a' }),
    null,
  )
  assert.equal(
    tocMarksKeyForRow({ derived: true, tocProjectName: 'a' }),
    null,
  )
})

test('non-derived rows read the one fetched project whatever they carry', () => {
  assert.equal(
    tocMarksKeyForRow({ derived: false, targetFile: 'b', tocProjectName: 'owner' }),
    'owner',
  )
  assert.equal(
    tocMarksKeyForRow({ derived: undefined, tocProjectName: 'doc' }),
    'doc',
  )
})
