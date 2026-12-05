import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore } from './project-store.mjs'
import { finalizeDocumentBuild } from './document-build-finalizer.mjs'

const manifest = {
  version: 1, kind: 'tlda-document', source: { format: 'qmd', renderer: 'quarto' }, document: { format: 'html' },
  pages: [{ file: 'chapter.html', width: 800, height: 1200 }], assets: [], sourceMapping: 'none',
  view: { kind: 'html-pages', capabilities: { presentation: false, sourceMapping: false, searchableText: false } },
}

// A build whose adapter reports failure still publishes what serves (a stub or
// the previous page), but the record must never say it succeeded -- not even
// in the window before the worker fails the row.
test('a failed adapter result is recorded as an error, never as success', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-finalizer-'))
  try {
    await initProjectStore(root)
    createProject({ name: 'chapter', documentRoots: [{ path: 'chapter.qmd', format: 'qmd' }] })
    const updates = []
    const reporter = { updateProject: async (_name, patch) => { updates.push(patch) }, broadcastSignal: () => {} }
    await finalizeDocumentBuild('chapter', { manifest, ok: false }, reporter)
    assert.equal(updates.at(-1).buildStatus, 'error')
    assert.equal(updates.at(-1).lastBuildSuccess, undefined)
    await finalizeDocumentBuild('chapter', { manifest, recordLastBuildSuccess: true }, reporter)
    assert.equal(updates.at(-1).buildStatus, 'success')
  } finally {
    await closeProjectStore?.()
    rmSync(root, { recursive: true, force: true })
  }
})
