import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import express from 'express'

import { closeProjectStore, createProject, initProjectStore, readProject } from '../lib/project-store.mjs'
import router from './projects.mjs'

// Token gating stays off in this process (no initAuth), so every request
// resolves to operator and the write gate admits it.

async function withApp(run) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-owner-clear-'))
  await initProjectStore(root)
  const app = express()
  app.use(express.json())
  app.use('/api/projects', router)
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  const base = `http://127.0.0.1:${server.address().port}/api/projects`
  try {
    await run(base)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

async function patchSourceOwner(base, name, body) {
  const response = await fetch(`${base}/${encodeURIComponent(name)}/source-owner`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() }
}

test('source-owner set keeps its guards and explicit null clears', async () => {
  await withApp(async base => {
    createProject({ name: 'owner-proj', mainFile: 'main.md', format: 'markdown' })
    createProject({ name: 'item-proj', mainFile: 'main.md', format: 'markdown' })

    // Set path, unchanged behavior.
    const set = await patchSourceOwner(base, 'item-proj', { sourceOwner: 'owner-proj' })
    assert.equal(set.status, 200)
    assert.equal((await readProject('item-proj')).sourceOwner, 'owner-proj')

    // Guards retained: absent, empty, self, and nonexistent all refuse.
    assert.equal((await patchSourceOwner(base, 'item-proj', {})).status, 400)
    assert.equal((await patchSourceOwner(base, 'item-proj', { sourceOwner: '' })).status, 400)
    assert.equal((await patchSourceOwner(base, 'item-proj', { sourceOwner: 'item-proj' })).status, 400)
    assert.equal((await patchSourceOwner(base, 'item-proj', { sourceOwner: 'no-such-proj' })).status, 400)
    assert.equal((await readProject('item-proj')).sourceOwner, 'owner-proj')

    // Explicit null clears through the merge-only store (stored null, which
    // every reader treats as absent).
    const clear = await patchSourceOwner(base, 'item-proj', { sourceOwner: null })
    assert.equal(clear.status, 200)
    assert.equal((await readProject('item-proj')).sourceOwner, null)

    // Clearing an already-ordinary project is an idempotent no-op success.
    const reclear = await patchSourceOwner(base, 'item-proj', { sourceOwner: null })
    assert.equal(reclear.status, 200)
  })
})
