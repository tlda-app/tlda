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
import { closeProjectStore, initProjectStore, sourceLifecycleStore, sourceDir, liveProjectDir } from '../lib/project-store.mjs'
import { readdirSync } from 'node:fs'
import { STRUCTURED_PAPER, BOUND_SPAN } from '../lib/outline/structured-paper.fixture.mjs'
import { CHOSEN_DEPTH_PAPER, PASSAGE_SPAN, CHAIN, PASSAGE_PARAGRAPH_1, PASSAGE_PARAGRAPH_2 } from '../lib/outline/chosen-depth-paper.fixture.mjs'
import { dirname } from 'node:path'
import { writeFileSync as writeBytes, mkdirSync as mkdirBytes } from 'node:fs'
import { labelKeysIn } from '../lib/outline/label-insert.mjs'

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

test('a label is inserted at an unlabelled row\'s attach point: preview, apply byte-exactly, the accepted source names it, undo restores', async () => {
  await withApp(async ({ call, head, accepted, submitted, first }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    const row = model.body.displays[0].rows[1]
    assert.equal(row.label, null)
    const open = { leaf: model.body.displays[0].leaf, row: 1, part: 'attach' }

    const preview = await call('POST', '/outline-apply', { slug: opened.body.slug, open, text: '\\label{eq:second}', mode: 'preview' })
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    assert.deepEqual([preview.body.before, preview.body.after], ['', '\\label{eq:second}'])
    assert.equal(preview.body.span.start, preview.body.span.end, 'the opened span is zero-width')
    assert.equal(submitted.length, 0)

    const applied = await call('POST', '/outline-apply', { slug: opened.body.slug, open, text: '\\label{eq:second}', mode: 'apply', expectedRevision: first })
    assert.equal(applied.status, 202, JSON.stringify(applied.body))
    const after = await accepted()
    const at = preview.body.span.start
    assert.equal(after, TEX.slice(0, at) + '\\label{eq:second}' + TEX.slice(at), 'only the label is inserted')
    assert.ok(after.includes('&\\le g(x)\\label{eq:second} % loose\n'), 'it sits after the row\'s content, before its comment')

    // The accepted source now names the key on that row. (GET /outline reads
    // the project's source directory, which this harness does not rewrite.)
    assert.deepEqual(labelKeysIn(after).get('eq:second'), [8])

    const undone = await call('POST', '/outline-apply', { undo: applied.body.undo, mode: 'apply' })
    assert.equal(undone.status, 202, JSON.stringify(undone.body))
    assert.equal(await accepted(), TEX)
    assert.notEqual(await head(), first)
  })
})

test('a label insertion is refused for a used key, a labelled row or anything but one \\label, and writes nothing', async () => {
  await withApp(async ({ call, head, submitted, first }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    const leaf = model.body.displays[0].leaf
    const used = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf, row: 1, part: 'attach' }, text: '\\label{eq:first}', mode: 'apply', expectedRevision: first })
    assert.equal(used.status, 400)
    assert.match(used.body.error, /eq:first\} is already used at main\.tex:7/)
    const usedInSub = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf, row: 1, part: 'attach' }, text: '\\label{sec:other}', mode: 'preview' })
    assert.equal(usedInSub.status, 400)
    assert.match(usedInSub.body.error, /sections\/other\.tex:1/)
    const labelled = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf, row: 0, part: 'attach' }, text: '\\label{eq:new}', mode: 'preview' })
    assert.equal(labelled.status, 400)
    assert.match(labelled.body.error, /already has \\label\{eq:first\}/)
    const prose = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf, row: 1, part: 'attach' }, text: 'g(x) \\label{eq:x}', mode: 'preview' })
    assert.equal(prose.status, 400)
    assert.equal(submitted.length, 0)
    assert.equal(await head(), first)
  }, { 'main.tex': TEX, 'sections/other.tex': '\\section{Other}\\label{sec:other}\n' })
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

// Non-ASCII on every side of the opened span: é (2 bytes), ≤ ∑ Ω (3 bytes),
// 𝔼 😀 (4 bytes, surrogate pairs in JS) in prose and comments, before and
// after; one case opens a right-hand side that itself holds 𝔼. The check is
// on the accepted file's BYTES. With OUTLINE_BYTES_DIR set, the before /
// applied / undone files are written there for sha256sum and cmp.
const UNICODE_TEX = [
  '% edits: refused',
  '\\section{Résumé — ≤ bounds} % café ≤ 𝔼',
  'We bound 𝔼[X] for naïve readers. % 𝔼 in a comment, é, ≤',
  '\\begin{align}',
  '  𝔼[X] &= ∑_i p_i x_i \\label{eq:mean} \\\\',
  '       &\\le 𝔼[\\max_i x_i] % ≤ é 𝔼',
  '\\end{align}',
  'and Ω follows. 😀',
  '',
].join('\n')

for (const [name, row, original, edited] of [
  ['3-byte rhs', 0, '∑_i p_i x_i', '∑_i x_i p_i + 😀'],
  ['rhs holding an astral character', 1, '𝔼[\\max_i x_i]', '\\max_i x_i'],
]) {
  test(`non-ASCII around and inside the opened span (${name}): only the span's bytes change; undo is byte-exact`, async () => {
    await withApp(async ({ call, first, head }) => {
      const lines = UNICODE_TEX.split('\n')
      const q = `?startLine=3&startCol=0&endLine=8&endCol=${lines[7].length}&file=main.tex`
      const opened = await call('GET', `/outline${q}`)
      assert.equal(opened.status, 200, JSON.stringify(opened.body))
      assert.ok(opened.body.slug, JSON.stringify(opened.body))
      const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
      const rows = model.body.displays[0].rows
      assert.equal(rows[row].rhs.text, original)
      const git = await (await sourceLifecycleStore('paper')).gitRepository()
      const bytesAt = async () => (await git.readRevisionFiles(await head(), ['main.tex'])).get('main.tex')
      const before = await bytesAt()
      assert.ok(before.equals(Buffer.from(UNICODE_TEX, 'utf8')))

      const applied = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf: model.body.displays[0].leaf, row, part: 'rhs' }, text: edited, mode: 'apply', expectedRevision: first })
      assert.equal(applied.status, 202, JSON.stringify(applied.body))
      const after = await bytesAt()
      // The span in BYTES: the UTF-8 length of the text before it, and of the span itself.
      const startChar = UNICODE_TEX.indexOf(original, UNICODE_TEX.indexOf('\\begin{align}'))
      const startByte = Buffer.byteLength(UNICODE_TEX.slice(0, startChar), 'utf8')
      const oldBytes = Buffer.byteLength(original, 'utf8')
      const newBytes = Buffer.byteLength(edited, 'utf8')
      assert.ok(after.subarray(0, startByte).equals(before.subarray(0, startByte)), 'every byte before the span is identical')
      assert.ok(after.subarray(startByte + newBytes).equals(before.subarray(startByte + oldBytes)), 'every byte after the span is identical')
      assert.ok(after.subarray(startByte, startByte + newBytes).equals(Buffer.from(edited, 'utf8')), 'the span holds exactly the new text')
      assert.equal(after.length - before.length, newBytes - oldBytes)

      const undone = await call('POST', '/outline-apply', { undo: applied.body.undo, mode: 'apply' })
      assert.equal(undone.status, 202, JSON.stringify(undone.body))
      const restored = await bytesAt()
      assert.ok(restored.equals(before), 'undo restores the exact original bytes')

      if (process.env.OUTLINE_BYTES_DIR) {
        const dir = `${process.env.OUTLINE_BYTES_DIR}/${name.replace(/[^a-z0-9]+/gi, '-')}`
        mkdirBytes(dir, { recursive: true })
        writeBytes(`${dir}/before.tex`, before)
        writeBytes(`${dir}/applied.tex`, after)
        writeBytes(`${dir}/undone.tex`, restored)
        writeBytes(`${dir}/span.json`, JSON.stringify({ startByte, oldBytes, newBytes, original, edited }) + '\n')
      }
    }, { 'main.tex': UNICODE_TEX })
  })
}

test('source that is not valid UTF-8 is refused, not rewritten lossily', async () => {
  const bad = Buffer.concat([Buffer.from(TEX.slice(0, TEX.indexOf('We now')), 'utf8'), Buffer.from([0xff]), Buffer.from(TEX.slice(TEX.indexOf('We now')), 'utf8')])
  await withApp(async ({ call, first, head }) => {
    const opened = await call('GET', `/outline${SPAN}`)
    assert.ok(opened.body.slug, JSON.stringify(opened.body))
    const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
    const res = await call('POST', '/outline-apply', { slug: opened.body.slug, open: { leaf: model.body.displays[0].leaf, row: 1, part: 'rhs' }, text: 'h(x)', mode: 'apply', expectedRevision: first })
    assert.equal(res.status, 422, JSON.stringify(res))
    assert.match(res.body.error, /not valid UTF-8/)
    assert.equal(await head(), first, 'nothing was written')
  }, { 'main.tex': bad })
})

// The design's passage: two paragraphs, then `\begin{equation}\label{eq:bias} A = B = C = D = E.`
const PAPER = CHOSEN_DEPTH_PAPER['main.tex']
const PSPAN = `?startLine=${PASSAGE_SPAN.startLine}&startCol=${PASSAGE_SPAN.startCol}&endLine=${PASSAGE_SPAN.endLine}&endCol=${PASSAGE_SPAN.endCol}&file=main.tex`

async function openPassage(call) {
  const opened = await call('GET', `/outline${PSPAN}`)
  assert.equal(opened.status, 200, JSON.stringify(opened.body))
  const model = await call('GET', `/outline-model?slug=${opened.body.slug}`)
  assert.equal(model.status, 200, JSON.stringify(model.body))
  return { slug: opened.body.slug, model: model.body }
}

// Apply `text` to the opened span, check that only that span changed, undo, and check the exact original came back.
async function applyAndUndo({ call, accepted, first }, slug, open, text, before) {
  const preview = await call('POST', '/outline-apply', { slug, open, text, mode: 'preview' })
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.equal(preview.body.before, before)
  const { start, end } = preview.body.span
  assert.equal(PAPER.slice(start, end), before)
  const applied = await call('POST', '/outline-apply', { slug, open, text, mode: 'apply', expectedRevision: first })
  assert.equal(applied.status, 202, JSON.stringify(applied.body))
  const after = await accepted()
  assert.equal(after, PAPER.slice(0, start) + text + PAPER.slice(end), 'only the opened span changed')
  assert.ok(after.includes('\\begin{equation}\\label{eq:bias}\n'), 'the label is byte-identical')
  const undone = await call('POST', '/outline-apply', { undo: applied.body.undo, mode: 'apply' })
  assert.equal(undone.status, 202, JSON.stringify(undone.body))
  assert.equal(await accepted(), PAPER, 'undo restores the original bytes exactly')
}

test('the design passage: outline-model answers two paragraphs with their sentences, and the display\'s chain with its links and summands', async () => {
  await withApp(async ({ call }) => {
    const { model } = await openPassage(call)
    assert.deepEqual(model.prose.map(p => p.sentences.length), [2, 1])
    assert.equal(model.prose[1].text, PASSAGE_PARAGRAPH_2)
    const row = model.displays[0].rows[0]
    assert.deepEqual(row.links.map(l => l.text), CHAIN)
    assert.deepEqual(row.links.map(l => l.relationBefore), [null, '=', '=', '=', '='])
    assert.deepEqual(row.links.map(l => l.summands.length), [2, 0, 3, 2, 0])
    assert.equal(row.label.key, 'eq:bias')
    assert.equal(row.punct.text, '.')
    assert.equal(row.lhs.text, CHAIN[0], 'the leading \\label is not part of the left side')
    assert.ok(!row.content.text.includes('\\label') && !row.content.text.endsWith('.'))
  }, CHOSEN_DEPTH_PAPER)
})

for (const [what, open, text, before] of [
  ['a paragraph', { paragraph: 1 }, 'The calculation is short.', PASSAGE_PARAGRAPH_2],
  ['a sentence', { paragraph: 0, sentence: 0 }, 'We first bound the bias.', 'We bound the bias of the local estimator before turning to its variance.'],
  ['one link of the chain', 'link:3', "\\tfrac{h^2}{2}\\mu_2(K)\\, f''(x) + o(h^2)", CHAIN[3]],
  ['one summand of one link', 'summand:2:1', "\\tfrac{h^2}{2}\\mu_2(K) f''(x)", "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du"],
  ['the left side, whose \\label leads the equation body', 'lhs', '\\operatorname{bias}(x)', CHAIN[0]],
  ['the whole equation (its content, not its label or full stop)', 'row', 'b(x) = O(h^2)', CHAIN.join(' = ')],
]) {
  test(`the design passage: opening ${what} previews, applies only those bytes, and undoes exactly`, async () => {
    await withApp(async (ctx) => {
      const { slug, model } = await openPassage(ctx.call)
      const leaf = model.displays[0].leaf
      const spec = typeof open !== 'string' ? open
        : open.startsWith('link:') ? { leaf, row: 0, part: 'link', link: Number(open.split(':')[1]) }
          : open.startsWith('summand:') ? { leaf, row: 0, part: 'summand', link: Number(open.split(':')[1]), summand: Number(open.split(':')[2]) }
            : { leaf, row: 0, part: open }
      await applyAndUndo(ctx, slug, spec, text, before)
    }, CHOSEN_DEPTH_PAPER)
  })
}

test('the design passage: a stale link apply is refused with a 409 and writes nothing; a missing summand is named', async () => {
  await withApp(async ({ call, head, accepted, first }) => {
    const { slug, model } = await openPassage(call)
    const leaf = model.displays[0].leaf
    const moved = await call('POST', '/outline-apply', { slug, open: { paragraph: 0, sentence: 0 }, text: 'We bound the bias first.', mode: 'apply', expectedRevision: first })
    assert.equal(moved.status, 202, JSON.stringify(moved.body))
    const now = await accepted()
    const stale = await call('POST', '/outline-apply', { slug, open: { leaf, row: 0, part: 'link', link: 4 }, text: 'o(1)', mode: 'apply', expectedRevision: first })
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal(stale.body.written, false)
    assert.equal(await accepted(), now, 'the refused apply wrote nothing')
    assert.notEqual(await head(), first)
    const none = await call('POST', '/outline-apply', { slug, open: { leaf, row: 0, part: 'summand', link: 1, summand: 0 }, text: 'x', mode: 'preview' })
    assert.equal(none.status, 400)
    assert.match(none.body.error, /no summand 0 in link 1 \(that link has no top-level \+ or -\)/)
  }, CHOSEN_DEPTH_PAPER)
})

// spaCy answers in Python string offsets (code points); the outline counts
// UTF-16 code units. An astral character is one code point and two units, so
// unless the offsets are converted, each 😀 or 𝔼 before a boundary moves it one
// unit early: the first sentence loses its full stop, the second starts with
// a space and loses its last letter, and an apply of that sentence writes
// around the wrong bytes. Measured before the fix: "…variance.A replacement
// sentence.h.", accepted.
const ASTRAL_P1 = PASSAGE_PARAGRAPH_1.replace('local estimator', 'local 😀 estimator').replace('the design density', 'the 𝔼 design density')
const ASTRAL_PAPER = PAPER.replace(PASSAGE_PARAGRAPH_1, ASTRAL_P1)
const [ASTRAL_S1, ASTRAL_S2] = ASTRAL_P1.match(/[^.]+\./g).map(s => s.trim())

test('astral characters before prose boundaries: the sentences are exact, and applying the second writes exactly its bytes', async () => {
  await withApp(async ({ call, accepted, first, head }) => {
    const { slug, model } = await openPassage(call)
    assert.deepEqual(model.prose[0].sentences.map(s => s.text), [ASTRAL_S1, ASTRAL_S2])
    const text = 'A replacement sentence with 😀.'
    const applied = await call('POST', '/outline-apply', { slug, open: { paragraph: 0, sentence: 1 }, text, mode: 'apply', expectedRevision: first })
    assert.equal(applied.status, 202, JSON.stringify(applied.body))
    assert.equal(applied.body.before, ASTRAL_S2)
    const after = ASTRAL_PAPER.replace(ASTRAL_S2, text)
    assert.equal(await accepted(), after, 'only the second sentence changed, its full stop and the space before it included')
    // The re-derived model is exact too: a second edit, past the first, lands on its own bytes.
    assert.equal(applied.body.outline?.rederived, true, JSON.stringify(applied.body.outline))
    const next = (await call('GET', `/outline-model?slug=${slug}`)).body
    assert.equal(next.revision, await head())
    assert.deepEqual(next.prose[0].sentences.map(s => s.text), [ASTRAL_S1, text])
    const term = "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du"
    const second = await call('POST', '/outline-apply', { slug, open: { leaf: next.displays[0].leaf, row: 0, part: 'summand', link: 2, summand: 1 }, text: '\\tfrac{h^2}{2} 𝔼 f', mode: 'apply', expectedRevision: next.revision })
    assert.equal(second.status, 202, JSON.stringify(second.body))
    assert.equal(await accepted(), after.replace(term, '\\tfrac{h^2}{2} 𝔼 f'))
    const undone = await call('POST', '/outline-apply', { undo: second.body.undo, mode: 'apply' })
    assert.equal(undone.status, 202, JSON.stringify(undone.body))
    assert.equal(await accepted(), after, 'undo restores the exact bytes')
    // Each model write is a rename of a finished temporary file: none is left behind.
    assert.deepEqual(readdirSync(join(liveProjectDir('paper'), '.tlda', 'outlines')), [`${slug}.model.json`])
  }, { 'main.tex': ASTRAL_PAPER })
})

// A source with CRLF line endings: clause-split.py must read the text exactly
// as written, or every offset after a line break comes back one short.
const CRLF_PAPER = PAPER.replace(/\n/g, '\r\n')
const [CRLF_S1, CRLF_S2] = PASSAGE_PARAGRAPH_1.match(/[^.]+\./g).map(s => s.trim())

test('a CRLF source: the sentences are exact, and applying the second writes exactly its bytes', async () => {
  await withApp(async ({ call, accepted, first }) => {
    const { slug, model } = await openPassage(call)
    assert.deepEqual(model.prose[0].sentences.map(s => s.text), [CRLF_S1, CRLF_S2])
    const applied = await call('POST', '/outline-apply', { slug, open: { paragraph: 0, sentence: 1 }, text: 'A replacement sentence.', mode: 'apply', expectedRevision: first })
    assert.equal(applied.status, 202, JSON.stringify(applied.body))
    assert.equal(await accepted(), CRLF_PAPER.replace(CRLF_S2, 'A replacement sentence.'))
  }, { 'main.tex': CRLF_PAPER })
})
