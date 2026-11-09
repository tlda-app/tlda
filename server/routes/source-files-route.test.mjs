import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import routes from './projects.mjs'
import { closeProjectStore, initProjectStore, sourceLifecycleStore } from '../lib/project-store.mjs'

test('readable source files are the current accepted revision, not a file an older revision held', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-files-'))
  const app = express()
  app.use(express.json())
  app.use('/api/projects', routes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/api/projects`
    const created = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'guidance', mainFile: 'CLAUDE.md', format: 'markdown' }) })
    assert.equal(created.status, 201)
    const git = await (await sourceLifecycleStore('guidance')).gitRepository()
    // The branch once tracked a private file; the next accepted revision does not.
    const older = await git.acceptRevision({ project: 'guidance', files: [
      { path: 'CLAUDE.md', content: '# Guidance\n' }, { path: 'projects/private/MEMORY.md', content: '# Private memory\n' }] })
    const head = await git.acceptRevision({ project: 'guidance', parent: older, files: [
      { path: 'CLAUDE.md', content: '# Guidance\n' }, { path: 'skills/writer/SKILL.md', content: '# Writer\n' }] })
    await git.advanceHead('guidance', head, null)
    const body = await (await fetch(`${url}/guidance/source-files`)).json()
    assert.deepEqual(body, { sourceRevision: head, files: ['CLAUDE.md', 'skills/writer/SKILL.md'] })
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
