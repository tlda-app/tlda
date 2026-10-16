import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boundCourseSources, deriveCourseBookSpec } from './course-book-spec.mjs'

test('course preparation reads each source from its own binding rather than a neighbouring copy', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bound-readiness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const index = join(root, 'index')
  const member = join(root, 'member')
  mkdirSync(join(index, 'chapters'), { recursive: true })
  mkdirSync(join(member, 'chapters'), { recursive: true })
  writeFileSync(join(index, 'index.qmd'), '# Schedule\n')
  writeFileSync(join(index, 'chapters', 'one.qmd'), '---\nready: false\n---\nStale copy\n')
  const current = '---\nready: true\n---\nCurrent member\n'
  writeFileSync(join(member, 'chapters', 'one.qmd'), current)
  const sources = boundCourseSources({
    index: { sourceDir: index, documentRoots: ['index.qmd'] },
    one: { sourceDir: member, documentRoots: [{ path: 'chapters/one.qmd' }] },
    wrong: { sourceDir: index, documentRoots: ['chapters/two.qmd'] },
    missing: { sourceDir: member, documentRoots: ['chapters/missing.qmd'] },
  })
  assert.equal(sources['chapters/one.qmd'], current)
  assert.equal(sources['chapters/missing.qmd'], null)
  assert.equal('chapters/two.qmd' in sources, false)
})

test('no bindings supplies no sources and a root cannot escape its binding', () => {
  assert.deepEqual(boundCourseSources({}), {})
  assert.throws(() => boundCourseSources({ one: { sourceDir: '/unused', documentRoots: ['../one.qmd'] } }), /invalid bound course source/)
})

test('bound selection cannot silently fall back to local declarations without its generator', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bound-selection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await assert.rejects(async () => {
    await deriveCourseBookSpec(root, { sourceBindings: {} })
  }, /requires bin\/generate-index\.py/)
})
