// The synctex span routes render through the root a source file belongs to,
// offsetting that root's local pages to global canvas pages.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { highlightTargetOffset } from './projects.mjs'
import { closeProjectStore, createProject, initProjectStore, outputDir, updateProject } from '../lib/project-store.mjs'

test('an appendix file selects the appendix target with its page offset', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-highlight-multi-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await initProjectStore(join(root, 'projects'))
  t.after(() => closeProjectStore())
  await createProject({ name: 'two-root', documentRoots: [{ path: 'manuscript.tex', format: 'svg' }] })
  const project = await updateProject('two-root', {
    pages: 8,
    targets: [
      { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
      { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
    ],
  })
  mkdirSync(outputDir('two-root'), { recursive: true })
  writeFileSync(join(outputDir('two-root'), 'manuscript-lookup.json'), JSON.stringify({
    meta: { texFile: 'manuscript.tex' }, lines: { 12: { page: 1, x: 1, y: 1 } },
  }))
  writeFileSync(join(outputDir('two-root'), 'supplementary_appendix-lookup.json'), JSON.stringify({
    meta: { texFile: 'supplementary_appendix.tex' },
    lines: { 'appendix_e.tex:174': { page: 2, x: 99, y: 367.8 } },
  }))

  assert.deepEqual(highlightTargetOffset('two-root', project, 'appendix_e.tex', 174),
    { texBase: 'supplementary_appendix', pageOffset: 3 })
  assert.deepEqual(highlightTargetOffset('two-root', project, 'manuscript.tex', 12),
    { texBase: 'manuscript', pageOffset: 0 })
  assert.deepEqual(highlightTargetOffset('two-root', project, 'renamed.tex', 12),
    { texBase: undefined, pageOffset: 0 }, 'an unknown file keeps the legacy primary default')
  assert.deepEqual(highlightTargetOffset('two-root', { mainFile: 'main.tex' }, 'appendix_e.tex', 174),
    { texBase: undefined, pageOffset: 0 }, 'no recorded targets keeps the legacy default')
})
