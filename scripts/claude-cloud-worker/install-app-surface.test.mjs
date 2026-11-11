import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import express from 'express'
import { createHostedEventsRouter } from '../../server/routes/hosted-events.mjs'
import { readAppSurface } from '../../daemon/app-surface.mjs'

const run = promisify(execFile)
const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'install-app-surface.sh')
const TOKEN = 'x'.repeat(40)

// The guidance machine's home, with the bundle where the generator writes it.
async function guidanceHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-surface-src-'))
  const src = path.join(home, 'surface')
  fs.mkdirSync(path.join(src, 'skills', 'builder'), { recursive: true })
  fs.writeFileSync(path.join(src, 'CLAUDE.md'), '# App lane guidance\nmarker-7f3a\n')
  fs.writeFileSync(path.join(src, 'skills', 'builder', 'SKILL.md'), '---\nname: builder\ndescription: test\n---\nbuild\n')
  const out = path.join(home, '.tlda', 'configs-team', 'app')
  fs.mkdirSync(out, { recursive: true })
  await run('tar', ['-czf', path.join(out, 'claude-surface.tar.gz'), '-C', src, 'CLAUDE.md', 'skills'])
  return home
}

// The server's route as mounted, with a service that knows one cloud bearer.
// The test server also answers as the curl proxy: absolute request URIs are
// cut to their path.
async function serve(appSurface, { binding = { claudeCloud: { accountContext: '/cloud' } }, ready = null } = {}) {
  const service = { authenticateOwner: async header => header === `Bearer ${TOKEN}` ? [binding] : null }
  const app = express()
  app.use((req, _res, next) => { if (/^https?:\/\//.test(req.url)) req.url = new URL(req.url).pathname; next() })
  app.use(createHostedEventsRouter(service, { appSurface, ready }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  return { server, port: server.address().port }
}

async function install({ port, token = TOKEN, home }) {
  const { stdout } = await run('bash', [script], { env: { ...process.env, HOME: home, PROXY: `127.0.0.1:${port}`, TLDA_FLEET_SERVER: 'http://fleet.test', TLDA_HOSTED_TOKEN: token } })
  return stdout
}

test('a cloud session installs the app surface the guidance daemon holds, and prints its CLAUDE.md', async t => {
  const source = await guidanceHome()
  const { server, port } = await serve(async () => ({ ...(await readAppSurface({ home: source })), source: 'mini:testing:bundle' }))
  t.after(() => server.close())
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-surface-dst-'))
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'unrelated'), { recursive: true })
  const out = await install({ port, home })
  assert.match(out, /^tlda app surface: installed ~\/\.claude\/CLAUDE\.md and 1 skills \(builder\) from mini:testing:bundle, sha256 [0-9a-f]{64}, generated /m)
  assert.match(out, /<app-lane-guidance[^>]*>\n# App lane guidance\nmarker-7f3a\n<\/app-lane-guidance>/)
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# App lane guidance\nmarker-7f3a\n')
  assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'builder', 'SKILL.md')))
  assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'unrelated')), 'skills the bundle does not name are kept')
})

test('a refused or corrupted fetch says why and leaves the installed surface alone', async t => {
  const source = await guidanceHome()
  const good = await readAppSurface({ home: source })
  const { server, port } = await serve(async () => ({ ...good, sha256: '0'.repeat(64), source: 's' }))
  t.after(() => server.close())
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-surface-dst-'))
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'previous')
  assert.match(await install({ port, home, token: 'y'.repeat(40) }), /answered HTTP 401: .*Unauthorized hosted recipient.*previous ~\/\.claude\/CLAUDE\.md and skills are unchanged/)
  assert.match(await install({ port, home }), /sha256 is [0-9a-f]{64} but the server named 0{64}/)
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), 'previous')
})

test('only a bearer bound to a Claude cloud session is served, and a missing bundle is named', async t => {
  const { server, port } = await serve(async () => assert.fail('not reached'), { binding: { openaiCloud: { owner: 'x' } } })
  t.after(() => server.close())
  const res = await fetch(`http://127.0.0.1:${port}/mcp/hosted/app-surface`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  assert.equal(res.status, 403)
  const missing = await readAppSurface({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'app-surface-none-')) })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /no app surface bundle at .*claude-surface\.tar\.gz: ENOENT/)
})

test('the surface is not served before the hosted bindings are restored', async t => {
  let release
  const ready = new Promise(resolve => { release = resolve })
  let asked = false
  const { server, port } = await serve(async () => { asked = true; return { ok: false, status: 404, error: 'none' } }, { ready })
  t.after(() => server.close())
  const pending = fetch(`http://127.0.0.1:${port}/mcp/hosted/app-surface`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(asked, false)
  release()
  assert.equal((await pending).status, 404)
  assert.equal(asked, true)
})
