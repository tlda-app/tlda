import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, createProject, initProjectStore, outputDir as getOutputDir } from '../lib/project-store.mjs'

async function withApp(t, run) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-signal-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    await run(`http://127.0.0.1:${server.address().port}/api/projects`)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

// A page load asks for the last cached build-queue signal to seed its pill. A
// document that has not built lately has none, and that is an ordinary answer:
// the browser logs every 404 as a failed request, so the seed asks for 204.
test('an uncached signal is 404 to ordinary readers and 204 to a caller that expects it empty', async t => {
  await withApp(t, async base => {
    const key = encodeURIComponent('signal:build-queue')
    assert.equal((await fetch(`${base}/never-built/signal/${key}`)).status, 404, 'the plain read keeps its 404')
    const optional = await fetch(`${base}/never-built/signal/${key}?optional=1`)
    assert.equal(optional.status, 204)
    assert.equal(await optional.text(), '')
  })
})

// A deck's build removes toc.json on purpose, so the project says whether one is
// there and the client asks only when it is.
test('the project says whether its build wrote a table of contents, and whether a build is queued', async t => {
  await withApp(t, async base => {
    for (const name of ['deck', 'chapter']) {
      assert.equal((await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, mainFile: `${name}.qmd`, format: 'qmd' }) })).status, 201)
    }
    mkdirSync(getOutputDir('chapter'), { recursive: true })
    writeFileSync(join(getOutputDir('chapter'), 'toc.json'), '[]')
    const info = async name => (await fetch(`${base}/${name}`)).json()
    assert.equal((await info('chapter')).tocAvailable, true)
    assert.equal((await info('deck')).tocAvailable, false)
    assert.equal((await info('deck')).buildQueued, false, 'nothing is queued, and the field is always present')
    const deck = await info('deck')
    assert.ok('acceptedAt' in deck, 'the latest save\'s accept time is always a field of the record')
    assert.equal(deck.acceptedAt, null, 'no save accepted')
    assert.ok('runningBuild' in deck, 'the running build is always a field of the record')
    assert.equal(deck.runningBuild, null, 'nothing running')
  })
})

test('the page-load seeds ask for the quiet answers', () => {
  const pill = readFileSync(new URL('../../src/pills/BuildProgressPill.tsx', import.meta.url), 'utf8')
  assert.match(pill, /signal:build-queue'\)\}\?optional=1`/)
  assert.match(pill, /response\.status === 200 \? response\.json\(\) : null/)
  const toc = readFileSync(new URL('../../src/panels/TocTab.tsx', import.meta.url), 'utf8')
  const slides = toc.slice(toc.indexOf("if (doc.format === 'slides')"))
  assert.ok(slides.indexOf('tocAvailable === false') < slides.indexOf('loadHtmlToc(doc.projectName)'), 'a deck asks the project before it asks for toc.json')
})
