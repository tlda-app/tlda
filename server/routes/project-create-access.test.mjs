import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { initAuth } from '../lib/auth.mjs'
import { initProjectStore, closeProjectStore, readProject } from '../lib/project-store.mjs'

// Creating a project is admitted by the bearer check alone. Whether the fleet
// has humans in it, who the caller says it is, and which message it cites do
// not decide it. A fleet store with a live human is present, as on every real
// server, which seeds its owner as a human at startup.
test('project creation admits a gated server token and refuses a missing or unknown one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-create-access-'))
  const previous = { rw: process.env.TLDA_TOKEN_RW, read: process.env.TLDA_TOKEN_READ, agent: process.env.TLDA_TOKEN_AGENT }
  process.env.TLDA_TOKEN_RW = 'rw-secret'
  delete process.env.TLDA_TOKEN_READ
  delete process.env.TLDA_TOKEN_AGENT
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  await initProjectStore(dir)
  const app = express()
  app.use(express.json())
  app.locals.fleetStore = {
    liveHumans: () => [{ id: 'fleet:owner', friendly_name: 'owner' }],
    resolveHumanByToken: () => null,
    getEventById: () => null,
  }
  app.use('/api/projects', projectRoutes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    initAuth({ tokenGating: false })
    for (const [key, name] of [['rw', 'TLDA_TOKEN_RW'], ['read', 'TLDA_TOKEN_READ'], ['agent', 'TLDA_TOKEN_AGENT']]) {
      if (previous[key] === undefined) delete process.env[name]
      else process.env[name] = previous[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/api/projects`
  const post = (name, { headers = {}, query = '' } = {}) => fetch(`${base}${query}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ name, title: name, mainFile: 'main.md', format: 'markdown' }),
  })

  const refused = [
    ['no token', 'refused-none', {}],
    ['an unknown bearer', 'refused-bearer', { headers: { authorization: 'Bearer not-a-token' } }],
    ['an unknown query token', 'refused-query', { query: '?token=not-a-token' }],
  ]
  for (const [label, name, request] of refused) {
    const response = await post(name, request)
    const body = await response.text()
    assert.equal(response.status, 401, `${label}: HTTP ${response.status} ${body}`)
    assert.equal(await readProject(name), null, `${label} wrote project ${name}`)
  }

  const admitted = await post('admitted', { headers: { authorization: 'Bearer rw-secret' } })
  assert.equal(admitted.status, 201, `the configured token: HTTP ${admitted.status} ${await admitted.clone().text()}`)
  assert.equal((await readProject('admitted'))?.name, 'admitted')
})

// dev-bot's ephemeral health probes are admitted archived so they never clutter
// the active picker; an ordinary project is not.
test('a dev-bot health probe is created archived and an ordinary project is not, with or without an old CLI\'s actor and approval_id', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-create-probe-'))
  initAuth({ tokenGating: false })
  await initProjectStore(dir)
  const app = express()
  app.use(express.json())
  app.locals.fleetStore = { liveHumans: () => [{ id: 'fleet:owner', friendly_name: 'owner' }] }
  app.use('/api/projects', projectRoutes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mainFile: 'index.md', format: 'markdown', ...body }),
  })
  const probe = await post({ name: 'devbot-materialize-8fadd543', title: 'Devbot file materialization probe' })
  assert.equal(probe.status, 201, await probe.clone().text())
  assert.equal((await probe.json()).archived, true)
  const ordinary = await post({ name: 'ordinary', title: 'Ordinary' })
  assert.equal(ordinary.status, 201, await ordinary.clone().text())
  assert.notEqual((await ordinary.json()).archived, true)

  // Receiver first: a CLI from before the gate's removal still sends actor and
  // approval_id on every create. The route reads neither, so neither refuses a
  // create or changes what a dev-bot probe is.
  const oldCli = await post({ name: 'from-an-old-cli', title: 'From an old CLI', actor: 'fleet:agent', approval_id: 8 })
  assert.equal(oldCli.status, 201, await oldCli.clone().text())
  assert.notEqual((await oldCli.json()).archived, true)
  const oldCliProbe = await post({ name: 'devbot-render-8fadd543-markdown', title: 'Devbot markdown render probe', actor: 'fleet:agent', approval_id: 8 })
  assert.equal(oldCliProbe.status, 201, await oldCliProbe.clone().text())
  assert.equal((await oldCliProbe.json()).archived, true)
})
