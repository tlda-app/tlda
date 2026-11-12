import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderRelevance } from './build-worker.mjs'
import { closeProjectStore, initProjectStore } from '../server/lib/project-store.mjs'

test('TeX render relevance carries unbuilt changes while preserving the own-change set', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-render-relevance-'))
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  const project = join(root, 'paper')
  mkdirSync(join(project, 'output'), { recursive: true })
  writeFileSync(join(project, 'project.json'), JSON.stringify({
    name: 'paper', format: 'svg', pages: 10, mainFile: 'paper.tex',
    documentRoots: ['paper.tex', 'response.tex'],
  }))
  writeFileSync(join(project, 'output/relevant-files.json'), JSON.stringify({ files: ['paper.tex', 'section.tex'] }))
  await initProjectStore(root)

  const own = ['notes.md']
  const carried = ['section.tex', ...own]
  const lifecycle = {
    listRevisionLifecycles: () => [],
    gitRepository: async () => ({
      diffRevisions: async base => ({ changed: base === 'built' ? carried : own, deleted: [] }),
    }),
  }
  const message = { name: 'paper', sourceRevision: 'current', acceptSeq: 3,
    scopeHeads: { publishedHead: 'unbuilt', scopeHead: 'built' } }
  const result = await renderRelevance(message, lifecycle)
  assert.equal(result.skip, false)
  assert.deepEqual(result.changedFiles, own)
  assert.deepEqual(result.scopeChangedFiles, carried)

  // A genuinely unrelated edit still publishes source without rendering.
  const outside = await renderRelevance({ ...message, scopeHeads: { publishedHead: 'built', scopeHead: 'built' } }, {
    ...lifecycle,
    gitRepository: async () => ({ diffRevisions: async () => ({ changed: own, deleted: [] }) }),
  })
  assert.equal(outside.skip, true)
  assert.equal(outside.reason, 'outside-tree')

  // A new root is relevant even though the old compiler never read it.
  const added = await renderRelevance(message, {
    ...lifecycle,
    gitRepository: async () => ({ diffRevisions: async () => ({ changed: ['response.tex'], deleted: [] }) }),
  })
  assert.equal(added.skip, false)
})
