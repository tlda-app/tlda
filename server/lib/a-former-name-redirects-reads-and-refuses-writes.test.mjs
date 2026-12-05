/**
 * **Under a former name, reads are redirected and writes are refused.**
 *
 * A request naming a renamed project's former name is answered from the one
 * resolver (S1): a read (GET, HEAD) under `/docs`, `/static`, `/api/projects`
 * or `/api/ref-commit` is redirected with 308 to the same path under the
 * current name, in one hop; a write is refused with 409 and `renamedTo`, and
 * is never redirected. On the Git transport the refusal is an ERR packet that
 * git prints, carrying the `RenamedTo` token the daemon reads (D3); a proposal
 * admission is refused the same way. A name no project has or had reaches the
 * route as before.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, resolveProjectName } from './project-store.mjs'
import { createFormerNameRoutes } from './former-name-routes.mjs'
import { createGitHttpHandler } from './git-http.mjs'
import { createSourceProposalAdmissionHandler } from './source-proposal-admission.mjs'
import { renamedToIn } from '../../shared/project-renamed.mjs'

const execFile = promisify(execFileCb)

// A store holding `deck-b`, once `deck-a`, and an unrelated `other`.
async function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-former-routes-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'deck-a', title: 'Deck', documentRoots: ['main.md'] })
  createProject({ name: 'other', title: 'Other', documentRoots: ['main.md'] })
  renameSync(join(root, 'deck-a'), join(root, 'deck-b'))
  const record = JSON.parse(readFileSync(join(root, 'deck-b', 'project.json'), 'utf8'))
  writeFileSync(join(root, 'deck-b', 'project.json'), JSON.stringify({ ...record, name: 'deck-b', formerNames: ['deck-a'] }))
  const projectExists = async name => { try { readFileSync(join(root, name, 'project.json')); return true } catch { return false } }
  const renamedProject = async name => (await projectExists(name)) ? null : ((await resolveProjectName(name))?.former ? (await resolveProjectName(name)).current : null)
  return { root, projectExists, renamedProject }
}

async function listen(t, app) {
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function routesApp(t, { authorize } = {}) {
  const s = await store(t)
  const app = express()
  for (const mount of ['/docs', '/static', '/api/projects', '/api/ref-commit']) {
    app.use(mount, createFormerNameRoutes({ mount, projectExists: s.projectExists, resolveProjectName, ...(authorize ? { authorize } : {}) }))
  }
  // The routes themselves: answer with what they were asked for, or 404 for a
  // name the store does not have, as the real ones do.
  app.all(/.*/, async (req, res) => {
    const name = decodeURIComponent(req.path.split('/')[req.path.startsWith('/api/') ? 3 : 2] || '').replace(/@.*$/, '')
    if (!(await s.projectExists(name))) return res.status(404).json({ error: 'Not found' })
    res.json({ served: req.originalUrl, method: req.method })
  })
  return { ...s, base: await listen(t, app) }
}

const ask = (base, path, init = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...init })

test('reads under a former name are redirected, in one hop, keeping the rest of the path and the query', async t => {
  const { base } = await routesApp(t)
  for (const [from, to] of [
    ['/docs/deck-a/app/slides.html?x=1#s2', '/docs/deck-b/app/slides.html?x=1'],
    ['/docs/deck-a/history/shadow-abc1234/quarto/slides.html', '/docs/deck-b/history/shadow-abc1234/quarto/slides.html'],
    ['/static/deck-a/lectures/one.qmd', '/static/deck-b/lectures/one.qmd'],
    ['/api/projects/deck-a', '/api/projects/deck-b'],
    ['/api/projects/deck-a/history?limit=5', '/api/projects/deck-b/history?limit=5'],
    ['/api/ref-commit/deck-a@abcdef1', '/api/ref-commit/deck-b@abcdef1'],
  ]) {
    const response = await ask(base, from)
    assert.equal(response.status, 308, from)
    assert.equal(response.headers.get('location'), to, from)
    const followed = await fetch(`${base}${response.headers.get('location')}`)
    assert.equal(followed.status, 200, `${to} is served`)
  }
  assert.equal((await ask(base, '/docs/deck-a/app/slides.html', { method: 'HEAD' })).status, 308)
})

test('writes under a former name are refused with the current name, never redirected', async t => {
  const { base } = await routesApp(t)
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    const response = await ask(base, '/api/projects/deck-a/source', { method, headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(response.status, 409, method)
    assert.equal(response.headers.get('location'), null)
    const body = await response.json()
    assert.equal(body.renamedTo, 'deck-b')
    assert.equal(renamedToIn(body.error), 'deck-b')
  }
})

test('current and unknown names reach the route as before', async t => {
  const { base } = await routesApp(t)
  assert.equal((await ask(base, '/docs/deck-b/app/slides.html')).status, 200)
  assert.equal((await ask(base, '/api/projects/other')).status, 200)
  const unknown = await ask(base, '/docs/never-a-project/app/slides.html')
  assert.equal(unknown.status, 404, 'an unknown name is 404, not redirected')
  assert.equal(unknown.headers.get('location'), null)
  assert.equal((await ask(base, '/api/projects/never-a-project', { method: 'DELETE' })).status, 404)
})

test('a reader who may not read is not told the current name', async t => {
  const { base } = await routesApp(t, { authorize: (_req, res) => res.status(401).json({ error: 'sign in' }) })
  const response = await ask(base, '/docs/deck-a/app/slides.html')
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('location'), null)
  assert.doesNotMatch(await response.text(), /deck-b/)
})

test('a push to a former name is refused on the Git transport, and the daemon reads the new name', async t => {
  const s = await store(t)
  let reached = 0
  const app = express()
  app.use(createGitHttpHandler({
    resolveIdentity: token => (token === 'fake' ? { name: 'daemon' } : null),
    repositoryForProject: async () => { reached++; throw new Error('no repository') },
    admitProposal: async () => { throw new Error('not reached') },
    renamedProject: s.renamedProject,
  }))
  const base = await listen(t, app)
  const checkout = mkdtempSync(join(tmpdir(), 'tlda-former-push-'))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  const git = args => execFile('git', ['-C', checkout, ...args], { encoding: 'utf8' })
  await git(['init', '-q', '-b', 'main'])
  await git(['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x'])
  const remote = `http://daemon-a:fake@${base.slice('http://'.length)}/git/deck-a`
  const pushed = await git(['push', remote, 'HEAD:refs/heads/x']).then(() => null, error => error)
  assert.ok(pushed, 'the push fails')
  assert.match(pushed.stderr, /remote error: RenamedTo deck-b: project deck-a was renamed to deck-b/)
  assert.equal(renamedToIn(pushed.stderr), 'deck-b', 'the daemon\'s reader finds the new name')
  const fetched = await git(['fetch', remote]).then(() => null, error => error)
  assert.equal(renamedToIn(fetched?.stderr), 'deck-b', 'a fetch is refused the same way')
  assert.equal(reached, 0, 'no repository was opened under the former name')
  // A fetch reaches the repository lookup directly (a push first meets the
  // source-operation guard).
  const unknown = await git(['fetch', `http://daemon-a:fake@${base.slice('http://'.length)}/git/never-a-project`]).then(() => null, error => error)
  assert.equal(renamedToIn(unknown?.stderr), null, 'positive control: an unknown name is not refused as renamed')
  assert.equal(reached, 1, 'an unknown name reaches the repository lookup, as before')
})

test('a proposal admission under a former name is refused with the current name', async t => {
  const s = await store(t)
  let opened = 0
  const handler = createSourceProposalAdmissionHandler({
    parseDaemonProposalRef: () => { throw new Error('not reached') },
    sourceLifecycleStore: async () => { opened++; throw new Error('not reached') },
    listProposalRefs: async () => [], admitProposal: async () => { throw new Error('not reached') },
    updateProject: async () => {}, recordServerPerfEvent: () => {}, log: () => {},
    checkExplicitOperation: async () => {},
    renamedProject: s.renamedProject,
  })
  const sent = []
  await handler({ send: text => sent.push(JSON.parse(text)), _daemonKey: 'daemon-a' }, { id: 7, project: 'deck-a', ref: 'refs/tlda/proposals/x', revision: 'a'.repeat(40) })
  assert.deepEqual(sent, [{ id: 7, error: 'RenamedTo deck-b: project deck-a was renamed to deck-b', renamedTo: 'deck-b' }])
  assert.equal(opened, 0)
})
