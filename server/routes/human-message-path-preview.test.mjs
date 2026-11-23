import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createLocalArtifacts } from '../../daemon/local-artifacts.mjs'

// Two test daemons, each a real read-document-text handler over its own home
// directory: a `~/` path names a different file on each, as it would on two
// machines. `air` is the machine a person sends from; `mini` is where that
// person's agents are minted (their spawn_machine_id).
async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), 'human-message-path-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.TLDA_CONFIG_DIR = dir
  await writeFile(join(dir, 'server.yaml'), `uploadDir: ${join(dir, 'uploads')}\n`)
  const homes = { 'air:testing': join(dir, 'air-home'), 'mini:testing': join(dir, 'mini-home'), 'agentbox:testing': join(dir, 'agent-home') }
  for (const home of Object.values(homes)) await mkdir(join(home, 'notes'), { recursive: true })
  const agentCwd = join(homes['agentbox:testing'], 'work')
  await mkdir(agentCwd)
  const daemons = Object.fromEntries(Object.keys(homes).map(key => [key, createLocalArtifacts({
    getServerUrl: () => 'http://unused',
    getFleetServerUrl: () => 'http://unused',
    resolveAgentCwd: id => (key === 'agentbox:testing' && id === 'fleet:agent' ? agentCwd : null),
  })]))
  const calls = []
  const sendDaemonEphemeral = async (key, op, params) => {
    calls.push([key, op, params])
    if (!daemons[key]) throw Object.assign(new Error(`No fleet-daemon connected for ${key}`), { code: 'NO_DAEMON' })
    const home = process.env.HOME
    process.env.HOME = homes[key]
    try {
      // The handler resolves `~/` synchronously before its first await.
      const pending = daemons[key].handlers[op](params)
      process.env.HOME = home
      return await pending
    } finally {
      process.env.HOME = home
    }
  }
  const daemonConnections = new Map([
    ['air:testing', { _machineId: 'air', _envName: 'testing', _hostname: 'Example-MacBook-Air-2.local', readyState: 1 }],
    ['mini:testing', { _machineId: 'mini', _envName: 'testing', _hostname: 'example-mini.local', readyState: 1 }],
    ['agentbox:testing', { _machineId: 'agentbox', _envName: 'testing', _hostname: 'agentbox', readyState: 1 }],
  ])
  const agents = {
    'fleet:person': { id: 'fleet:person', human: true },
    'fleet:agent': { id: 'fleet:agent', route_daemon_key: 'agentbox:testing' },
  }
  const events = {
    1: { id: 1, from: 'fleet:person', text: 'Open ~/notes/todo.md, and ~/notes/missing.md.', metadata: { context: { machine: 'example-macbook-air-2' } } },
    2: { id: 2, from: 'fleet:agent', metadata: null },
  }
  const { createFleetRouter } = await import('./fleet.mjs')
  const app = express()
  app.use(createFleetRouter({
    requireOperationRead: (_req, _res, next) => next(),
    fleetStore: {
      getEventById: async id => events[id] || null,
      getAgent: async id => agents[id] || null,
      getAgentDaemonRoute: async id => (agents[id]?.route_daemon_key ? { daemon_key: agents[id].route_daemon_key } : null),
      getFleetPref: async (id, key) => (id === 'fleet:person' && key === 'spawn_machine_id' ? 'mini:testing' : null),
      setFleetPref: async () => {},
    },
    sendDaemonEphemeral,
    daemonConnections,
  }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const base = `http://127.0.0.1:${server.address().port}`
  const preview = async (event, path) => {
    const response = await fetch(`${base}/api/file-preview?event=${event}&path=${encodeURIComponent(path)}&render=markdown`)
    return { status: response.status, body: await response.json() }
  }
  return { homes, agentCwd, calls, preview }
}

test('a person\'s path opens from the machine named in the message header', async t => {
  const { homes, calls, preview } = await harness(t)
  await writeFile(join(homes['air:testing'], 'notes', 'todo.md'), '# Air todo')
  await writeFile(join(homes['mini:testing'], 'notes', 'todo.md'), '# Mini todo')
  const { status, body } = await preview(1, '~/notes/todo.md')
  assert.equal(status, 200, JSON.stringify(body))
  assert.match(body.html, /Air todo/)
  assert.deepEqual(calls.map(([key]) => key), ['air:testing'])
})

test('a person\'s path that exists only on the mint machine opens from there after the header machine fails', async t => {
  const { homes, calls, preview } = await harness(t)
  await writeFile(join(homes['mini:testing'], 'notes', 'todo.md'), '# Mini only')
  const { status, body } = await preview(1, '~/notes/todo.md')
  assert.equal(status, 200, JSON.stringify(body))
  assert.match(body.html, /Mini only/)
  assert.deepEqual(calls.map(([key]) => key), ['air:testing', 'mini:testing'])
})

test('a person\'s path that exists on neither machine names the path and both machines tried', async t => {
  const { preview } = await harness(t)
  const { status, body } = await preview(1, '~/notes/missing.md')
  assert.equal(status, 404)
  assert.match(body.error, /~\/notes\/missing\.md/)
  assert.match(body.error, /air:testing \(sent from\)/)
  assert.match(body.error, /mini:testing \(fleet:person's mint machine\)/)
})

test('control: an agent\'s path is still read through the agent\'s own daemon route, relative to its cwd', async t => {
  const { agentCwd, calls, preview } = await harness(t)
  await writeFile(join(agentCwd, 'plan.md'), '# Agent plan')
  const { status, body } = await preview(2, 'plan.md')
  assert.equal(status, 200, JSON.stringify(body))
  assert.match(body.html, /Agent plan/)
  assert.deepEqual(calls, [['agentbox:testing', 'read-document-text', { agent_id: 'fleet:agent', path: 'plan.md' }]])
})

test('a person\'s path their message does not name is refused before any daemon is called', async t => {
  const { homes, calls, preview } = await harness(t)
  await writeFile(join(homes['air:testing'], 'notes', 'secret.md'), '# Not in the message')
  for (const path of ['~/notes/secret.md', '/Users/person/notes/todo.md', 'notes/todo.md']) {
    const { status, body } = await preview(1, path)
    assert.equal(status, 400, `${path}: ${JSON.stringify(body)}`)
    assert.match(body.error, /does not name this path/)
  }
  assert.deepEqual(calls, [])
})
