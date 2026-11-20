import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { checkAgentDeckEdits } from './agent-slide-preservation.mjs'
import routes from '../routes/projects.mjs'

test('HTTP source-room refuses agent deletion before sync and lets an approved cut reach submission', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-slide-wire-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const before = '---\nformat: revealjs\n---\n## Imagining Something That Isn\'t There {#imagining-something-that-isnt-there}\nText\n## Experiments: Imagining the Sample {#experiments-imagining-the-sample}\nPlot\n## Observational: Imagining Randomization {#observational-imagining-randomization}\nPlot\n'
  const after = before.slice(0, before.indexOf('## Experiments:'))
  const head = 'a'.repeat(40)
  let submissions = 0
  const manager = {
    bindSource() {}, sync: async () => {}, standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async () => { submissions++; return { ok: true, revision: 'b'.repeat(40) } },
  }
  const fleetStore = { findAgent: async id => ({ human: id === 'fleet:skip' }), getEventById: async id => ({ type: 'chat', from: id === 7 ? 'fleet:skip' : 'fleet:writer' }) }
  const daemon = createSourceRoomDaemon({
    projectDir: name => join(root, name), readProject: async name => ({ name, mainFile: 'deck.qmd' }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({
      head: async () => head,
      readManifest: async () => [{ path: 'deck.qmd', mode: '100644', sha256: 'blob' }],
      readBlobBytes: async () => Buffer.from(before),
    }) }),
    readClientSourceManifest: async () => ['deck.qmd'], gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, fn) => fn(),
    checkAgentEdits: args => checkAgentDeckEdits({ ...args, fleetStore }),
    log: { warn() {}, error() {} },
  })
  const app = express(); app.use(express.json()); app.locals.sourceRoomDaemon = daemon; app.use('/api/projects', routes)
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { daemon.closeAll(); await new Promise(resolve => server.close(resolve)) })
  const submit = extra => fetch(`http://127.0.0.1:${server.address().port}/api/projects/deck/source-room/files`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      editedBy: 'fleet:writer', expectedRevision: head, files: [{ path: 'deck.qmd', content: after }], ...extra,
    }),
  })
  const refused = await submit({})
  assert.equal(refused.status, 403)
  const error = (await refused.json()).error
  assert.match(error, /#experiments-imagining-the-sample/)
  assert.match(error, /#observational-imagining-randomization/)
  assert.equal(submissions, 0)
  assert.equal((await submit({ approval_id: 8 })).status, 403)
  assert.equal(submissions, 0)
  const accepted = await submit({ approval_id: 7 })
  assert.equal(accepted.status, 202, JSON.stringify(await accepted.json()))
  assert.equal(submissions, 1)
  assert.equal((await submit({ editedBy: 'fleet:skip' })).status, 202)
  assert.equal((await submit({ editedBy: null })).status, 202)
  assert.equal(submissions, 3)
})
