import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitSyncManager } from './git-sync-manager.mjs'

test('binding reports recompute display parents from current bindings without changing source ownership', async () => {
  const root = mkdtempSync(join(tmpdir(), 'picker-binding-report-'))
  const bindingsFile = join(root, 'bindings.json')
  const bindings = {
    course: { bindingId: 'course', sourceDir: '/work/course' },
    chapter: { bindingId: 'chapter', sourceDir: '/work/course/chapter' },
    note: { bindingId: 'note', sourceDir: '/work/course/chapter/note' },
    outside: { bindingId: 'outside', sourceDir: '/work/course-copy/note' },
  }
  writeFileSync(bindingsFile, JSON.stringify(bindings))
  const manager = createGitSyncManager({ bindingsFile, daemonId: 'test', server: 'https://example.invalid' })
  try {
    const first = manager.bindingRecords()
    assert.deepEqual(first.map(row => [row.project, row.pickerParent]), [
      ['course', null], ['chapter', 'course'], ['note', 'chapter'], ['outside', null],
    ])
    assert.deepEqual(first.map(row => row.sourceDir), Object.values(bindings).map(row => row.sourceDir))
    assert.equal(manager.getSourceDir('note'), bindings.note.sourceDir)
    delete bindings.chapter
    writeFileSync(bindingsFile, JSON.stringify(bindings))
    assert.equal(manager.bindingRecords().find(row => row.project === 'note').pickerParent, 'course')
    bindings.projection = { bindingId: 'projection', sourceDir: '/work/course', sourceOwner: 'course' }
    writeFileSync(bindingsFile, JSON.stringify(bindings))
    assert.equal(manager.bindingRecords().find(row => row.project === 'note').pickerParent, 'course')
    assert.equal(manager.bindingRecords().find(row => row.project === 'projection').pickerParent, 'course')
    delete bindings.projection
    bindings.duplicate = { bindingId: 'duplicate', sourceDir: '/work/course' }
    writeFileSync(bindingsFile, JSON.stringify(bindings))
    assert.equal(Object.hasOwn(manager.bindingRecords().find(row => row.project === 'note'), 'pickerParent'), false)
  } finally {
    await manager.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})
