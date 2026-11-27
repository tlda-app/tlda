// The two outline routes OutlineShape has always called (GET outline-model,
// POST outline-apply), repaired, with an opened token at a chosen depth:
// preview writes nothing; apply submits through the source transaction pinned
// to the revision the outline was opened at; undo restores exact bytes.
// Real project store and real Git revision store; submitFiles is recorded
// with the pin check the real one makes (the real one runs in the app).
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore, sourceLifecycleStore, sourceDir } from '../lib/project-store.mjs'
import { STRUCTURED_PAPER, BOUND_SPAN } from '../lib/outline/structured-paper.fixture.mjs'
import { dirname } from 'node:path'

// The revision store commits; give the test its own identity rather than the host's.
for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 'outline-test', GIT_AUTHOR_EMAIL: 'outline-test@example.invalid', GIT_COMMITTER_NAME: 'outline-test', GIT_COMMITTER_EMAIL: 'outline-test@example.invalid' })) process.env[k] ??= v

const TEX = [
  '\\documentclass{article}',
  '\\usepackage{amsmath}',
  '\\begin{document}',
  'We now bound the error term. % keep this comment',
  'By convexity,',
  '\\begin{align}',
  '  f(x) &= \\frac{a=b}{2} \\label{eq:first} \\\\',
  '       &\\le g(x) % loose',
  '\\end{align}',
  'and the claim follows.',
  '\\end{document}',
  '',
].join('\n')

async function withApp(fn, files = { 'main.tex': TEX }) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-outline-routes-'))
  const submitted = []
  const app = express()
  app.use(express.json())
  app.locals.sourceRoomDaemon = {
    async submitFiles(project, payload) {
      const git = await (await sourceLifecycleStore(project)).gitRepository()
      const head = await git.head(project)
      submitted.push({ project, expectedRevision: payload.expectedRevision, path: payload.files[0].path })
      if (payload.expectedRevision !== head) {
        return { status: 409, body: { ok: false, status: 'stale-base', error: `stale base: caller pinned ${payload.expectedRevision}, accepted head is ${head}` } }
      }
      // The real room submits its whole working tree; files the request does
      // not name are carried over unchanged.
      const carried = new Map((await git.readRevisionFiles(head, (await git.readManifest(head)).map(e => e.path))))
      for (const f of payload.files) carried.set(f.path, Buffer.from(f.content))
      const next = await git.acceptRevision({ project, parent: head, files: [...carried].map(([path, content]) => ({ path, content })) })
      await git.advanceHead(project, next, head)
      return { status: 202, body: { ok: true, status: 'submitted', revision: next } }
    },
  }
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const created = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'paper', mainFile: 'main.tex', format: 'svg' }) })
    assert.equal(created.status, 201)
    const git = await (await sourceLifecycleStore('paper')).gitRepository()
    const first = await git.acceptRevision({ project: 'paper', files: Object.entries(files).map(([path, content]) => ({ path, content })) })
    await git.advanceHead('paper', first, null)
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(sourceDir('paper'), path)), { recursive: true })
      writeFileSync(join(sourceDir('paper'), path), content)
    }
    const call = async (method, path, body) => {
      const r = await fetch(`${base}/paper${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: r.status, body: await r.json() }
    }
    const head = () => git.head('paper')
    const accepted = async (path = 'main.tex') => (await git.readRevisionFiles(await head(), [path])).get(path)?.toString('utf8')
    await fn({ call, head, accepted, submitted, first })
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

// Lines 4-10 (1-indexed) of TEX: the prose, the align and the closing clause.
const SPAN = '?startLine=4&startCol=0&endLine=10&endCol=22&file=main.tex'

test('outline-model answers the outline and, for the display, each row\'s sides and label or attachment point', async () => {
  await withApp(async ({ call, first }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    assert.equal(opened.status, 200, JSON.stringify(opened.body))
    assert.ok(opened.body.slug, 'the token model was written')
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    assert.equal(model.status, 200, JSON.stringify(model.body))
    assert.equal(model.body.revision, first)
    assert.match(model.body.markdown, /\[l\d+\] ⟦display⟧/)
    const display = model.body.displays[0]
    assert.equal(display.env, 'align')
    assert.deepEqual(display.rows.map(r => [r.lhs.text, r.relation.text, r.rhs.text]), [['f(x)', '=', '\\frac{a=b}{2}'], ['', '\\le', 'g(x)']])
    assert.equal(display.rows[0].label.key, 'eq:first')
    assert.equal(display.rows[1].label, null)
    assert.ok(Number.isInteger(display.rows[1].attach))
  })
})

test('an opened right-hand side previews without writing, applies byte-exactly, and undoes to the original bytes', async () => {
  await withApp(async ({ call, head, accepted, submitted, first }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    const leaf = model.body.displays[0].leaf
    const open = { leaf, row: 1, part: 'rhs' }

    const preview = await call('POST', '/outline-apply', { slug: opened.body.slug, open, text: 'g(x) + \\varepsilon', mode: 'preview' })
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    assert.equal(preview.body.written, false)
    assert.deepEqual([preview.body.before, preview.body.after], ['g(x)', 'g(x) + \\varepsilon'])
    assert.equal(TEX.slice(preview.body.span.start, preview.body.span.end), 'g(x)')
    assert.equal(submitted.length, 0, 'preview submits nothing')
    assert.equal(await head(), first)

    const applied = await call('POST', '/outline-apply', { slug: opened.body.slug, open, text: 'g(x) + \\varepsilon', mode: 'apply', expectedRevision: first })
    assert.equal(applied.status, 202, JSON.stringify(applied.body))
    assert.equal(applied.body.written, true)
    assert.deepEqual(submitted.at(-1), { project: 'paper', expectedRevision: first, path: 'main.tex' })
    const after = await accepted()
    const { start, end } = preview.body.span
    assert.equal(after.slice(0, start), TEX.slice(0, start), 'every byte before the opened token is identical')
    assert.equal(after.slice(start + 'g(x) + \\varepsilon'.length), TEX.slice(end), 'every byte after it is identical, comment and label included')
    assert.ok(after.includes('&\\le g(x) + \\varepsilon % loose\n'))

    const undone = await call('POST', '/outline-apply', { undo: applied.body.undo, mode: 'apply' })
    assert.equal(undone.status, 202, JSON.stringify(undone.body))
    assert.equal(await accepted(), TEX, 'undo restores the original bytes exactly')
  })
})

test('apply against a revision that is no longer the head is refused with a 409 and writes nothing', async () => {
  await withApp(async ({ call, head, accepted, first }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    const open = { leaf: model.body.displays[0].leaf, row: 0, part: 'rhs' }
    const ok = await call('POST', '/outline-apply', { slug: opened.body.slug, open, text: '\\tfrac{a=b}{2}', mode: 'apply', expectedRevision: first })
    assert.equal(ok.status, 202)
    const moved = await head()
    const stale = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { ...open, row: 1 }, text: 'h(x)', mode: 'apply', expectedRevision: first })
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal(await head(), moved)
    assert.ok(!(await accepted()).includes('h(x)'))
    // An undo whose span no longer holds what it wrote is refused too.
    const wrongUndo = await call('POST', '/outline-apply', { undo: { ...ok.body.undo, expect: 'something else' }, mode: 'apply' })
    assert.equal(wrongUndo.status, 409)
  })
})

test('the move-only outline still answers its check and never writes', async () => {
  await withApp(async ({ call, submitted }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    const rewritten = model.body.markdown.replace('⟦display⟧ ', '⟦display⟧ changed ')
    const verdict = await call('POST', '/outline-apply', { slug: opened.body.slug, editedMd: rewritten })
    assert.equal(verdict.status, 200)
    assert.match(verdict.body.violations.join('\n'), /TEXT REWRITTEN/)
    assert.equal(verdict.body.written, false)
    assert.equal(submitted.length, 0)
  })
})

test('a structured paper: the opened right-hand side in an \\input sub-file changes only its bytes; the main file and the other section stay byte-identical', async () => {
  await withApp(async ({ call, accepted, first }) => {
    const q = `?startLine=${BOUND_SPAN.startLine}&startCol=${BOUND_SPAN.startCol}&endLine=${BOUND_SPAN.endLine}&endCol=${BOUND_SPAN.endCol}&file=${encodeURIComponent(BOUND_SPAN.file)}`
    const opened = await call('GET', `/outline${q}`)
    assert.equal(opened.status, 200, JSON.stringify(opened.body))
    assert.ok(opened.body.slug, JSON.stringify(opened.body))
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    assert.equal(model.body.file, BOUND_SPAN.file)
    const rows = model.body.displays[0].rows
    assert.deepEqual(rows.map(r => r.relation.text), ['=', '\\le', '='], 'the align chain splits into its three rows')
    assert.deepEqual(rows.map(r => r.label?.key ?? null), ['eq:err', 'eq:mid', null])
    assert.equal(rows[0].rhs.text, '\\phi(y) - f(0)')
    assert.ok(Number.isInteger(rows[2].attach), 'the unlabelled row shows where a label can attach')

    const bound = STRUCTURED_PAPER['sections/bound.tex']
    const applied = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf: model.body.displays[0].leaf, row: 1, part: 'rhs' }, text: 'y\\, f\'(y)', mode: 'apply', expectedRevision: first })
    assert.equal(applied.status, 202, JSON.stringify(applied.body))
    const old = "\\tfrac{1}{2}\\, y\\, f'(y)"
    const at = bound.indexOf(old)
    assert.equal(await accepted(BOUND_SPAN.file), bound.slice(0, at) + "y\\, f'(y)" + bound.slice(at + old.length))
    assert.equal(await accepted('main.tex'), STRUCTURED_PAPER['main.tex'], 'the main file is untouched')
    assert.equal(await accepted('sections/setup.tex'), STRUCTURED_PAPER['sections/setup.tex'], 'the other section, which holds the \\eqref target, is untouched')
    assert.ok((await accepted(BOUND_SPAN.file)).startsWith('% edits: refused\n'), 'the edits-refused header is kept')

    const undone = await call('POST', '/outline-apply', { undo: applied.body.undo, mode: 'apply' })
    assert.equal(undone.status, 202)
    for (const [path, content] of Object.entries(STRUCTURED_PAPER)) assert.equal(await accepted(path), content, `${path} is back to its exact bytes`)
  }, STRUCTURED_PAPER)
})
