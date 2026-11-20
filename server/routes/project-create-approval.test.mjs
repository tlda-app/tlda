import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { initProjectStore, closeProjectStore, readProject } from '../lib/project-store.mjs'

test('new projects require a human caller or a server-verified Skip message; relinks do not create', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-create-approval-'))
  await initProjectStore(dir)
  const app = express()
  app.use(express.json())
  app.locals.fleetStore = {
    resolveHumanByToken: actor => actor === 'fleet:human' ? { id: actor, human: true } : null,
    getEventById: id => id === 7 ? { type: 'chat', from_id: 'fleet:skip' }
      : id === 8 ? { type: 'chat', from_id: 'fleet:agent' }
      : id === 9 ? { type: 'activity', from_id: 'fleet:skip' } : null,
  }
  app.use('/api/projects', projectRoutes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'proposal', mainFile: 'main.md', ...body }),
  })
  for (const body of [{}, { actor: 'fleet:agent' }, { actor: 'fleet:agent', approval_id: 8 }, { approval_id: 9 }, { approval_id: 999 }, { relink: true }]) {
    const response = await post(body)
    assert.equal(response.status, 403)
    assert.match((await response.json()).error, /Markdown.*existing project/)
    assert.equal(await readProject('proposal'), null)
  }
  assert.equal((await post({ actor: 'fleet:agent', approval_id: 7 })).status, 201)
  assert.equal((await post({ actor: 'fleet:agent', relink: true })).status, 200)
  assert.equal((await post({ actor: 'fleet:human', name: 'human-project' })).status, 201)
  // An agent cannot spoof a devbot probe name when its actor is present.
  assert.equal((await post({ actor: 'fleet:agent', name: 'devbot-materialize-8fadd543', title: 'Devbot file materialization probe' })).status, 403)
  // dev-bot's ephemeral health probe is admitted archived so it never clutters the active picker.
  const devbotRes = await post({ name: 'devbot-materialize-8fadd543', title: 'Devbot file materialization probe', mainFile: 'index.md', format: 'markdown' })
  assert.equal(devbotRes.status, 201)
  assert.equal((await devbotRes.json()).archived, true)
})
