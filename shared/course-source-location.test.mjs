import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { courseSourceLocation } from './course-source-location.mjs'

test('course location uses physical containment rather than prefixes or aliases', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'course-location-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const course = join(dir, 'course'), item = join(course, '_projects', 'item')
  const outside = join(dir, 'course-copy')
  await mkdir(item, { recursive: true })
  await mkdir(outside)
  assert.equal((await courseSourceLocation(item, course)).insideCourse, true)
  assert.equal((await courseSourceLocation(course, course)).insideCourse, true)
  assert.equal((await courseSourceLocation(outside, course)).insideCourse, false)
  await symlink(item, join(dir, 'item-alias'))
  assert.equal((await courseSourceLocation(join(dir, 'item-alias'), course)).insideCourse, true)
  await symlink(outside, join(course, 'outside-alias'))
  const result = await courseSourceLocation(join(course, 'outside-alias'), course)
  assert.equal(result.insideCourse, false)
  assert.equal(result.resolvedSourceDir, await realpath(outside))
  assert.ok(Number.isFinite(Date.parse(result.observedAt)))
})

test('missing directories fail the location read rather than claim outside', async () => {
  await assert.rejects(courseSourceLocation(null, '/example/course'), /both linked checkout/)
  await assert.rejects(courseSourceLocation('/nonexistent-course-item', '/nonexistent-course'), /ENOENT/)
})
