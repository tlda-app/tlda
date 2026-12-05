// An outline opened at a chosen depth keeps working across the build its own
// apply starts. The model behind it is server state: it used to be written
// under `output/outlines/`, and build publication swaps `output/` wholesale,
// so the build after the first apply deleted it and the next preview answered
// "no outline model … (ENOENT)". The outline route tests never build, so this
// runs the real unified server with a real LaTeX build of the synthetic paper.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, stopServer, unusedPort } from '../lib/unified-server-test-harness.mjs'
import { CHOSEN_DEPTH_PAPER, PASSAGE_SPAN } from '../lib/outline/chosen-depth-paper.fixture.mjs'

for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 'outline-test', GIT_AUTHOR_EMAIL: 'outline-test@example.invalid', GIT_COMMITTER_NAME: 'outline-test', GIT_COMMITTER_EMAIL: 'outline-test@example.invalid' })) process.env[k] ??= v

const tools = (() => {
  try { execFileSync('latex', ['--version'], { stdio: 'ignore' }); execFileSync('dvisvgm', ['--version'], { stdio: 'ignore' }); return null } catch { return 'latex and dvisvgm are needed to build the synthetic paper' }
})()

test('the outline model survives the build its apply starts: the next preview reads a model at the new head', { skip: tools || false, timeout: 300_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'outline-model-build-'))
  const server = await startServer({ port: await unusedPort(), projectsDir: join(root, 'projects'), fleetDb: join(root, 'fleet.db') })
  t.after(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }) })
  const api = `${server.origin}/api/projects/paper`
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const json = async (response) => ({ status: response.status, body: await response.json().catch(() => ({})) })
  async function built(revision) {
    let last = null
    for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 250))) {
      last = (await json(await fetch(`${api}/build/status`))).body
      if (last.sourceRevision === revision && !last.queued && last.status !== 'building') break
    }
    assert.equal(last?.sourceRevision, revision, `the build of ${revision} was reached; last status ${JSON.stringify({ status: last?.status, sourceRevision: last?.sourceRevision, queued: last?.queued })}`)
    assert.equal(last.status, 'success', `the build of ${revision} published: ${JSON.stringify(last.errors || last.log?.slice(-400))}`)
  }

  const src = CHOSEN_DEPTH_PAPER['main.tex']
  assert.equal((await post(`${server.origin}/api/projects`, { name: 'paper', documentRoots: [{ path: 'main.tex', format: 'svg' }] })).status, 201)
  const pushed = await json(await post(`${api}/source-room/files`, { sourceManifest: ['main.tex'], expectedRevision: null, files: [{ path: 'main.tex', content: src }], editedBy: 'outline-test' }))
  assert.ok(pushed.body.ok && pushed.body.revision, JSON.stringify(pushed))
  await built(pushed.body.revision)

  const sp = PASSAGE_SPAN
  const opened = await json(await fetch(`${api}/outline?startLine=${sp.startLine}&startCol=${sp.startCol}&endLine=${sp.endLine}&endCol=${sp.endCol}&file=${sp.file}`))
  assert.ok(opened.body.slug, JSON.stringify(opened))
  const slug = opened.body.slug
  const model = (await json(await fetch(`${api}/outline-model?slug=${slug}`))).body
  assert.equal(model.revision, pushed.body.revision)

  const sentence = { paragraph: 0, sentence: 0 }
  const applied = await json(await post(`${api}/outline-apply`, { slug, open: sentence, text: 'We bound the bias first.', mode: 'apply', expectedRevision: model.revision }))
  assert.equal(applied.body.written, true, JSON.stringify(applied))
  const head = applied.body.undo.expectedRevision
  await built(head)

  const after = await json(await fetch(`${api}/outline-model?slug=${slug}`))
  assert.equal(after.status, 200, `the model is still there after the build: ${JSON.stringify(after.body)}`)
  assert.equal(after.body.revision, head, 'the model was re-derived at the head the apply wrote')
  const preview = await json(await post(`${api}/outline-apply`, { slug, open: sentence, text: 'We bound the bias.', mode: 'preview', expectedRevision: after.body.revision }))
  assert.equal(preview.status, 200, `the next preview is answered: ${JSON.stringify(preview.body)}`)
  assert.equal(preview.body.before, 'We bound the bias first.')
  assert.equal(preview.body.written, false)
})
