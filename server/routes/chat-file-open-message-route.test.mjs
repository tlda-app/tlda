// A chip in a message naming a sender-relative Markdown path, clicked while a
// different project (whose accepted source lacks the path) is open, opens the
// sender's bytes — the same copy the preview showed — instead of 404ing on
// the viewed project's accepted source.
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore, projectPartsRoot, readProject, readProjectPartsManifest, sourceDir, sourceLifecycleStore, updateProject } from '../lib/project-store.mjs'

const SENDER_BYTES = '# Sender notes\n\nas written in the sender checkout.\n'
const EVENT_ID = 7

async function withPartsServer({ sender, machine = null, namedPath = 'notes/shared.md', readPath = null, checkout = null }, fn) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-chat-file-open-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  const submissions = []
  const reads = []
  app.locals.fleetStore = {
    getEventById: async id => id === EVENT_ID ? {
      id: EVENT_ID, type: 'chat', from: sender.id, text: `see ${namedPath} for details`,
      metadata: machine ? { context: { machine } } : {},
    } : null,
    getAgent: async () => sender,
    getAgentDaemonRoute: async () => ({ daemon_key: 'owner:test' }),
    liveHumans: async () => [],
  }
  app.locals.sendDaemonEphemeral = async (key, op, params) => { reads.push({ key, op, params }); return { text: SENDER_BYTES, ...(readPath ? { path: readPath } : {}) } }
  // The project's bound checkout, as adoptClickedSourceDocument answers for it:
  // a path inside `checkout.root` is that checkout's file, adopted under its
  // project-relative path with the checkout's own bytes; anything else is not.
  const adoptions = []
  if (checkout) {
    app.locals.adoptClickedSourceDocument = async (project, path) => {
      adoptions.push({ project, path })
      if (!path.startsWith(`${checkout.root}/`)) return null
      const relative = path.slice(checkout.root.length + 1)
      const dest = join(sourceDir(project), relative)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, checkout.bytes)
      const git = await (await sourceLifecycleStore(project)).gitRepository()
      const head = await git.head(project)
      const revision = await git.acceptRevision({ project, parent: head, files: [{ path: relative, content: checkout.bytes }] })
      await git.advanceHead(project, revision, head)
      const current = await readProject(project)
      await updateProject(project, { documentRoots: [...(current.documentRoots || []), { path: relative, format: 'markdown' }] })
      return { tracked: true, path: relative, wasTracked: true, submission: { ok: true, revision } }
    }
  }
  app.locals.daemonConnections = new Map(machine ? [[`${machine}:test`, { _machineId: machine, readyState: 1 }]] : [])
  // The room daemon's half, honestly: the bytes land in project source and the
  // lifecycle advances past a real revision holding them.
  app.locals.sourceRoomDaemon = {
    async submitFiles(project, payload) {
      submissions.push({ project, payload })
      const file = payload.files[0]
      const dest = join(sourceDir(project), file.path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.content)
      const git = await (await sourceLifecycleStore(project)).gitRepository()
      const head = await git.head(project)
      const revision = await git.acceptRevision({ project, parent: head, files: [{ path: file.path, content: file.content }] })
      await git.advanceHead(project, revision, head)
      return { status: 200, body: { ok: true, revision } }
    },
  }
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const created = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'recovered', mainFile: 'main.md', format: 'markdown' }),
    })
    assert.equal(created.status, 201)
    await fn(base, { submissions, reads, adoptions })
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

const agent = { id: 'fleet:author' }
const human = { id: 'fleet:skip', human: true }

test('a message-relative path opens the sender bytes although the open project lacks the path', async () => {
  await withPartsServer({ sender: agent }, async (base, { submissions, reads }) => {
    const response = await fetch(`${base}/recovered/parts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'notes/shared.md', event: EVENT_ID }),
    })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.ok, true)
    assert.match(result.outputFile, /\.html$/)
    assert.equal(reads.length, 1, 'the bytes come from the sender daemon read')
    assert.deepEqual(reads[0].params, { agent_id: 'fleet:author', path: 'notes/shared.md' })
    assert.equal(submissions.length, 1)
    assert.equal(submissions[0].payload.files[0].content, SENDER_BYTES, 'the filed copy is the previewed copy')
  })
})

test('without the message identity the same path still 404s on the open project', async () => {
  await withPartsServer({ sender: agent }, async base => {
    const response = await fetch(`${base}/recovered/parts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'notes/shared.md' }),
    })
    assert.equal(response.status, 404)
    assert.match((await response.json()).error, /not in the accepted source/)
  })
})

test('a person sender is read on the sending machine with the naming gate intact', async () => {
  await withPartsServer({ sender: human, machine: 'mini' }, async (base, { reads }) => {
    const response = await fetch(`${base}/recovered/parts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'notes/shared.md', event: EVENT_ID }),
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).ok, true)
    assert.equal(reads[0].key, 'mini:test', 'read on the machine the message was sent from')
  })
  await withPartsServer({ sender: human, machine: 'mini' }, async base => {
    const response = await fetch(`${base}/recovered/parts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'notes/other.md', event: EVENT_ID }),
    })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /does not name this path/)
  })
})

test('the click transient part reads the message copy too', async () => {
  await withPartsServer({ sender: agent }, async base => {
    const response = await fetch(`${base}/recovered/parts/transient`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'notes/shared.md', event: EVENT_ID, title: 'shared.md', clicked: true }),
    })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.ok, true)
    const parts = (await readProjectPartsManifest('recovered')).parts
    assert.equal(parts.length, 1)
    assert.equal(readFileSync(join(projectPartsRoot('recovered'), parts[0].path), 'utf8'), SENDER_BYTES)
  })
})

test('an absolute human-message preview uses the named path and the sending machine', async () => {
  const path = '/fixture/sender/notes.markdown'
  await withPartsServer({ sender: human, machine: 'fixture-host', namedPath: path }, async (base, { reads, submissions }) => {
    const preview = body => fetch(`${base}/recovered/parts/transient`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal((await preview({ sourcePath: path })).status, 400)
    assert.equal((await preview({ sourcePath: path, event: EVENT_ID + 1 })).status, 404)
    assert.equal((await preview({ sourcePath: '/fixture/elsewhere/notes.markdown', event: EVENT_ID })).status, 400)
    assert.deepEqual(reads, [])
    const response = await preview({ sourcePath: path, event: EVENT_ID, clicked: true })
    assert.equal(response.status, 200)
    assert.deepEqual(reads, [{ key: 'fixture-host:test', op: 'read-document-text', params: { path } }])
    const result = await response.json()
    const part = (await readProjectPartsManifest('recovered')).parts.find(row => row.id === result.partId)
    assert.equal(readFileSync(join(projectPartsRoot('recovered'), part.path), 'utf8'), SENDER_BYTES)
    assert.deepEqual(submissions, [])
  })
})

// 2026-12-01: an agent working in the course repository named a project's
// wireframe by its path from there, `_projects/<project>/notes/wireframe.md`.
// Clicking the chip inside that project filed the agent's bytes under that path:
// a second, frozen copy that never showed the wireframe's later edits. A file
// the project's own checkout holds is that project's document, opened live.
test('a message path that resolves into the project checkout opens that live file, not a copy', async () => {
  const checkout = { root: '/fixture/course/_projects/recovered', bytes: '# Wireframe\n\nthe checkout copy, edited since.\n' }
  await withPartsServer({
    sender: agent,
    namedPath: '_projects/recovered/notes/wireframe.md',
    readPath: `${checkout.root}/notes/wireframe.md`,
    checkout,
  }, async (base, { submissions, adoptions }) => {
    const response = await fetch(`${base}/recovered/parts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: '_projects/recovered/notes/wireframe.md', event: EVENT_ID }),
    })
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    assert.deepEqual(adoptions, [{ project: 'recovered', path: `${checkout.root}/notes/wireframe.md` }])
    assert.equal(result.outputFile, 'notes/wireframe.html', 'the project-relative document, not the sender-relative path')
    assert.deepEqual(submissions, [], 'the sender bytes are not filed')
    const roots = (await readProject('recovered')).documentRoots.map(root => root.path ?? root)
    assert.ok(!roots.some(path => path.startsWith('_projects/')), `no sender-relative root: ${JSON.stringify(roots)}`)
  })
})

test('a message path outside every checkout of the project still files the sender bytes', async () => {
  const checkout = { root: '/fixture/course/_projects/recovered', bytes: 'unused' }
  await withPartsServer({ sender: agent, readPath: '/fixture/elsewhere/notes/shared.md', checkout }, async (base, { submissions, adoptions }) => {
    const response = await fetch(`${base}/recovered/parts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'notes/shared.md', event: EVENT_ID }),
    })
    assert.equal(response.status, 200)
    assert.equal(adoptions.length, 1)
    assert.equal(submissions.length, 1)
    assert.equal(submissions[0].payload.files[0].content, SENDER_BYTES)
  })
})
