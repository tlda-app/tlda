// A `.qmd` or `.tex` named in chat is a place in the open project only when
// the project's checkout tracks it and its accepted revision holds it. The
// lookup declares nothing and submits nothing, whatever it answers.
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore, outputDir, readProject, sourceLifecycleStore } from '../lib/project-store.mjs'

const CHECKOUT = '/author/paper'
const EVENT_ID = 9

async function withPaper(fn) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-place-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  const lookups = []
  const submissions = []
  // The bound checkout, as the daemon's `repo-path` answers for it: files under
  // CHECKOUT are tracked under their checkout-relative path, `drafts/` is in
  // the repository but untracked, and anything else is no checkout's.
  app.locals.clickedSourceOwner = async (project, path) => {
    lookups.push({ project, path })
    if (!path.startsWith(`${CHECKOUT}/`)) return null
    const relative = path.slice(CHECKOUT.length + 1)
    return { key: 'mini:test', answer: { inRepo: true, tracked: !relative.startsWith('drafts/'), path: relative.startsWith('drafts/') ? null : relative } }
  }
  app.locals.sourceRoomDaemon = { async submitFiles(project, payload) { submissions.push({ project, payload }); return { status: 500, body: { ok: false } } } }
  app.locals.fleetStore = {
    getEventById: async id => id === EVENT_ID ? { id: EVENT_ID, type: 'chat', from: 'fleet:author', text: 'see sections/intro.tex' } : null,
    getAgent: async () => ({ id: 'fleet:author' }),
    getAgentDaemonRoute: async () => ({ daemon_key: 'mini:test' }),
  }
  // The sender's daemon reads the file where its author meant it.
  app.locals.sendDaemonEphemeral = async () => ({ text: '\\section{Intro}\n', path: `${CHECKOUT}/sections/intro.tex` })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const created = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'paper', mainFile: 'main.tex', format: 'svg' }),
    })
    assert.equal(created.status, 201)
    const git = await (await sourceLifecycleStore('paper')).gitRepository()
    const revision = await git.acceptRevision({ project: 'paper', parent: null, files: [
      { path: 'main.tex', content: '\\documentclass{article}\\begin{document}\\input{sections/intro}\\end{document}\n' },
      { path: 'sections/intro.tex', content: '\\section{Intro}\n' },
      { path: 'chapters/one.qmd', content: '# One\n' },
      { path: 'chapters/_shared.qmd', content: 'shared\n' },
    ] })
    await git.advanceHead('paper', revision, null)
    const place = async (path, event) => {
      const params = new URLSearchParams({ path, ...(event ? { event: String(event) } : {}) })
      const response = await fetch(`${base}/paper/source-place?${params}`)
      return { status: response.status, body: await response.json() }
    }
    await fn({ place, lookups, submissions, revision })
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

test('an \\input fragment the paper carries is a place in the paper, and nothing is declared', async () => {
  await withPaper(async ({ place, submissions }) => {
    const rootsBefore = (await readProject('paper')).documentRoots
    const { status, body } = await place(`${CHECKOUT}/sections/intro.tex`)
    assert.equal(status, 200)
    assert.equal(body.reached, true)
    assert.equal(body.projectPath, 'sections/intro.tex')
    assert.equal(body.page, 'main.html', 'a TeX file is a place in the paper SyncTeX maps')
    assert.deepEqual((await readProject('paper')).documentRoots, rootsBefore, 'no root is declared')
    assert.equal(submissions.length, 0, 'nothing is submitted')
  })
})

// The pages a build made, as its document manifest records them.
function writePages(pages) {
  mkdirSync(outputDir('paper'), { recursive: true })
  writeFileSync(join(outputDir('paper'), 'document-manifest.json'), JSON.stringify({
    version: 1, kind: 'tlda-document', source: { format: 'qmd', renderer: 'quarto' }, document: { format: 'html' },
    pages: pages.map(page => ({ width: 800, height: 1200, ...page })),
    view: { kind: 'html-pages', capabilities: { presentation: false, sourceMapping: false, searchableText: false } },
  }))
}

test('a Quarto file opens at the page the build made from it, not one named after it', async () => {
  await withPaper(async ({ place }) => {
    writePages([
      { file: 'chapters/one-solutions.html', source: { file: 'chapters/one.qmd' } },
      { file: 'chapters/two.html', source: { file: 'chapters/two.qmd' } },
    ])
    assert.deepEqual((await place(`${CHECKOUT}/chapters/one.qmd`)).body.page, 'chapters/one-solutions.html')
    const fragment = (await place(`${CHECKOUT}/chapters/_shared.qmd`)).body
    assert.deepEqual([fragment.reached, fragment.page], [true, null], 'an included fragment has no page of its own among several')
    assert.match(fragment.reason, /included by one of paper's 2 pages/)
    writePages([{ file: 'chapters/one-solutions.html', source: { file: 'chapters/one.qmd' } }])
    const single = (await place(`${CHECKOUT}/chapters/_shared.qmd`)).body
    assert.equal(single.page, 'chapters/one-solutions.html', 'with one page, the fragment is in it')
    assert.equal(single.pageSource, 'chapters/one.qmd', 'the page is named by the source the workspace shows it from')
  })
})

test('a file the checkout holds but the accepted source does not is not reached', async () => {
  await withPaper(async ({ place, revision }) => {
    const { body } = await place(`${CHECKOUT}/sections/appendix.tex`)
    assert.equal(body.reached, false)
    assert.match(body.reason, new RegExp(`not in paper's accepted source at ${revision.slice(0, 7)}`))
  })
})

test('an untracked file and a file outside the checkout are not reached, and say which', async () => {
  await withPaper(async ({ place }) => {
    assert.match((await place(`${CHECKOUT}/drafts/scratch.tex`)).body.reason, /in paper's checkout on mini:test but not tracked/)
    assert.match((await place('/elsewhere/notes.qmd')).body.reason, /not in a checkout bound to paper/)
  })
})

test('a message-relative path is resolved where its sender found it', async () => {
  await withPaper(async ({ place, lookups }) => {
    const { body } = await place('sections/intro.tex', EVENT_ID)
    assert.equal(body.reached, true)
    assert.equal(lookups.at(-1).path, `${CHECKOUT}/sections/intro.tex`)
    const unresolved = await place('sections/intro.tex')
    assert.equal(unresolved.body.reached, false)
    assert.match(unresolved.body.reason, /no message was given/)
  })
})

test('only .qmd and .tex are asked about', async () => {
  await withPaper(async ({ place }) => {
    assert.equal((await place(`${CHECKOUT}/notes.md`)).status, 400)
  })
})

test('a PDF the paper builds opens the paper; one from elsewhere is to add; one in the checkout is neither', async () => {
  await withPaper(async ({ place, submissions }) => {
    const rootsBefore = (await readProject('paper')).documentRoots
    const built = (await place(`${CHECKOUT}/main.pdf`)).body
    assert.deepEqual([built.reached, built.builtFrom, built.projectPath, built.page], [true, 'main.tex', 'main.tex', 'main.html'],
      'the build output of a .tex the paper carries is the paper, never a second root')
    const checkoutFile = (await place(`${CHECKOUT}/figures/plot.pdf`)).body
    assert.deepEqual([checkoutFile.reached, checkoutFile.inCheckout], [false, true])
    assert.match(checkoutFile.reason, /already a file of paper's checkout/)
    const elsewhere = (await place('/downloads/reading.pdf')).body
    assert.deepEqual([elsewhere.reached, elsewhere.inCheckout], [false, false])
    assert.deepEqual((await readProject('paper')).documentRoots, rootsBefore)
    assert.equal(submissions.length, 0)
  })
})
