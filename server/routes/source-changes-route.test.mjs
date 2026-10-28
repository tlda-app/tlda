import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import routes from './projects.mjs'
import { closeProjectStore, initProjectStore, sourceLifecycleStore } from '../lib/project-store.mjs'

test('source comparison returns changed and deleted dependencies from exact accepted revisions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-changes-'))
  const app = express()
  app.use(express.json())
  app.use('/api/projects', routes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/api/projects`
    const created = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'deck', mainFile: 'deck.qmd', format: 'qmd' }) })
    assert.equal(created.status, 201)
    const git = await (await sourceLifecycleStore('deck')).gitRepository()
    const files = [{ path: 'deck.qmd', content: '## Figure\n{{< include plot.qmd >}}\n![plot](plot.svg)\n' }, { path: 'plot.qmd', content: 'plot(1)' }, { path: 'plot.svg', content: '<svg/>' }, { path: 'old.svg', content: '<svg/>' }]
    const base = await git.acceptRevision({ project: 'deck', files })
    const head = await git.acceptRevision({ project: 'deck', parent: base, files: [files[0], { ...files[1], content: 'plot(2)' }, { ...files[2], content: '<svg><circle/></svg>' }] })
    await git.advanceHead('deck', head, null)
    const response = await fetch(`${url}/deck/source-changes?base=${base}&head=${head}`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { base, head, changed: ['plot.qmd', 'plot.svg'], deleted: ['old.svg'] })
    const identical = await fetch(`${url}/deck/source-changes?base=${head}&head=${head}`)
    assert.deepEqual(await identical.json(), { base: head, head, changed: [], deleted: [] })
    const absent = await fetch(`${url}/deck/source-changes?base=${'0'.repeat(40)}&head=${head}`)
    assert.equal(absent.status, 409)
    const malformed = await fetch(`${url}/deck/source-changes?base=HEAD&head=${head}`)
    assert.equal(malformed.status, 400)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
