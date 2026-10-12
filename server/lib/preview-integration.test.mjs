import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { retainArtifact } from './build-artifacts.mjs'
import { assembleStaticHalf, integrationItems, readIntegrationArtifact, refreshPreviewFromIntegration, runPreviewIntegration } from './preview-integration.mjs'
import { createPreviewCopyReceiver } from '../routes/preview-copy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const DIST = join(REPO, 'dist')
const CONFIG = join(REPO, 'config', 'deployments', 'preview-store')

function writePage(dir, rel, title, body) {
  const path = join(dir, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`)
}

function fixtureCourse(root) {
  writeFileSync(join(root, 'index.qmd'), '# Course\n\n## Schedule\n\n| Date | Class |\n|---|---|\n| Th Oct 8 | [Alpha](chapters/a.qmd) |\n')
  writeFileSync(join(root, '_quarto.yml'), 'project:\n  type: book\nbook:\n  title: Course\n  chapters:\n    - index.qmd\n    - chapters/a.qmd\n    - chapters/b.qmd\n')
  mkdirSync(join(root, 'chapters'), { recursive: true })
  writeFileSync(join(root, 'chapters', 'a.qmd'), '# Alpha\n')
  writeFileSync(join(root, 'chapters', 'b.qmd'), '# Beta\n')
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'generate-index.py'), 'from pathlib import Path\nprint(Path(__file__).with_name("book-spec.json").read_text())\n')
  writeFileSync(join(root, 'bin', 'book-spec.json'), JSON.stringify({
    version: 1,
    index: 'index.qmd',
    documents: ['index.qmd', 'chapters/a.qmd', 'chapters/b.qmd'],
    decks: [],
    assets: ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'],
  }))
  mkdirSync(join(root, 'homework', 'handouts'), { recursive: true })
  writeFileSync(join(root, 'homework', 'handouts', 'sample-handout.zip'), 'zip bytes')
}

function retainPage(storeRoot, project, root, body, { buildId = null, sourceRevision = 'a'.repeat(40) } = {}) {
  const from = mkdtempSync(join(tmpdir(), 'tlda-preview-int-fix-'))
  const page = root.replace(/\.qmd$/i, '.html')
  writePage(from, page, `${project} ${body}`, body)
  try {
    return retainArtifact({ project, root, branch: 'main', fromDir: from, sourceRevision, storeRoot, buildId })
  } finally {
    rmSync(from, { recursive: true, force: true })
  }
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-int-'))
  const courseDir = join(root, 'course')
  const projectsDir = join(root, 'projects')
  const storeRoot = join(root, 'store')
  const staticDir = join(root, 'served')
  mkdirSync(courseDir, { recursive: true })
  mkdirSync(projectsDir, { recursive: true })
  mkdirSync(storeRoot, { recursive: true })
  mkdirSync(staticDir, { recursive: true })
  fixtureCourse(courseDir)
  for (const project of ['index', 'a', 'b']) mkdirSync(join(projectsDir, project), { recursive: true })
  retainPage(storeRoot, 'index', 'index.qmd', 'v1')
  retainPage(storeRoot, 'a', 'chapters/a.qmd', 'v1')
  retainPage(storeRoot, 'b', 'chapters/b.qmd', 'v1-old', { buildId: 'oldbuild-1' })
  const second = retainPage(storeRoot, 'b', 'chapters/b.qmd', 'v1-new', { buildId: 'newbuild-1' })
  return { root, courseDir, projectsDir, storeRoot, staticDir, second }
}

const LANDING = '<html><head><title>Course</title><link rel="stylesheet" href="css/site.css"></head>'
  + '<body><table><tbody><tr><td>Day</td><td><a href="book/chapters/a.html">Alpha</a> <a href="book/homework/handouts/sample-handout.zip">Download</a></td></tr></tbody></table></body></html>'
const CSS = 'body{margin:0}'

function seedFetch(url) {
  const path = String(url)
  const body = path.endsWith('/static/index.html') ? LANDING : path.endsWith('/static/css/site.css') ? CSS : null
  if (body === null) return Promise.resolve({ ok: false, status: 404, text: async () => '' })
  return Promise.resolve({ ok: true, status: 200, text: async () => body })
}

test('integration items map manifest sources to member projects, solutions reported not linked', async () => {
  const { projectsDir } = harness()
  const { items, skipped } = integrationItems({
    documents: ['index.qmd', 'chapters/a.qmd', 'homework/hw.solutions.qmd'],
    decks: [],
    assets: ['homework/handouts/sample-handout.zip'],
  }, projectsDir)
  assert.deepEqual(items.map(item => item.project).sort(), ['a', 'index'])
  assert.equal(skipped.length, 1)
  assert.match(skipped[0].reason, /no member project/)
  assert.deepEqual(integrationItems({ assets: ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'] }, projectsDir).assets, ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'])
})

test('artifact choice is selected, else newest retained, else none', async () => {
  const { storeRoot } = harness()
  const chosen = readIntegrationArtifact('b', 'chapters/b.qmd', 'main', storeRoot)
  assert.equal(chosen.via, 'selected')
  assert.equal(chosen.entry.buildId, 'newbuild-1')
  const bRoots = join(storeRoot, '.build-artifacts', 'b', 'main')
  rmSync(join(bRoots, readdirSync(bRoots)[0], 'selected.json'))
  const fallback = readIntegrationArtifact('b', 'chapters/b.qmd', 'main', storeRoot)
  assert.equal(fallback.via, 'newest')
  assert.equal(fallback.entry.buildId, 'newbuild-1')
  const missing = readIntegrationArtifact('b', 'chapters/nothing.qmd', 'main', storeRoot)
  assert.equal(missing.via, 'none')
  assert.equal(missing.entry, null)
})

test('static half links member bytes, seeds the landing once, then carries it', async t => {
  assert.ok(existsSync(join(DIST, 'index.html')), 'run the client build before this integration test')
  const h = harness()
  const quartoPath = join(h.courseDir, '_quarto.yml')
  writeFileSync(quartoPath, readFileSync(quartoPath, 'utf8')
    .replace('    - chapters/b.qmd\n', '    - chapters/b.qmd\n    - chapters/no-project.qmd\n    - chapters/no-artifact.qmd\n'))
  const specPath = join(h.courseDir, 'bin', 'book-spec.json')
  const spec = JSON.parse(readFileSync(specPath, 'utf8'))
  spec.documents.push('chapters/no-project.qmd', 'chapters/no-artifact.qmd')
  writeFileSync(specPath, JSON.stringify(spec))
  writeFileSync(join(h.courseDir, 'chapters', 'no-project.qmd'), '# No project\n')
  writeFileSync(join(h.courseDir, 'chapters', 'no-artifact.qmd'), '# No artifact\n')
  mkdirSync(join(h.projectsDir, 'no-artifact'))
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir: h.staticDir, secret: 'shhh', isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/api/preview-copy`
  const calls = []
  const logs = []
  const countingFetch = async target => { calls.push(String(target)); return seedFetch(target) }
  const base = {
    courseDir: h.courseDir, projectsDir: h.projectsDir, storeRoot: h.storeRoot,
    staticDir: h.staticDir, distDir: DIST, configDir: CONFIG,
    receiverUrl: url, secret: 'shhh', statePath: join(h.root, 'state.json'),
    fetchImpl: countingFetch, log: line => logs.push(line),
  }
  const first = await runPreviewIntegration(base)
  assert.equal(first.delivered, true)
  assert.equal(first.members, 3)
  assert.ok(logs.includes('[preview-integration] skipped chapters/no-project.qmd: no member project no-project'))
  assert.ok(logs.includes('[preview-integration] skipped chapters/no-artifact.qmd: no retained artifact'))
  assert.ok(logs.includes('[preview-integration] skipped homework/handouts/missing-handout.zip: asset missing'))
  assert.ok(first.skipped.some(item => item.source === 'homework/handouts/missing-handout.zip' && item.reason === 'asset missing'))
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), LANDING)
  assert.equal(readFileSync(join(h.staticDir, 'static', 'css', 'site.css'), 'utf8'), CSS)
  assert.equal(readFileSync(join(h.staticDir, 'static', 'book', 'homework', 'handouts', 'sample-handout.zip'), 'utf8'), 'zip bytes')
  assert.equal(readFileSync(join(h.staticDir, 'app', 'book', 'homework', 'handouts', 'sample-handout.zip'), 'utf8'), 'zip bytes')
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'a.html'), 'utf8'), /a v1/)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'b.html'), 'utf8'), /v1-new/)
  assert.ok(existsSync(join(h.staticDir, 'static', 'book', 'index.html')))
  assert.ok(existsSync(join(h.staticDir, 'app', 'book', 'chapters', 'a.html')))
  assert.ok(existsSync(join(h.staticDir, 'index.html')))
  const manifest = JSON.parse(readFileSync(join(h.staticDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.documents['qtm285-book'].pages, 3)
  const pageInfo = JSON.parse(readFileSync(join(h.staticDir, 'static', 'page-info.json'), 'utf8'))
  assert.ok(pageInfo.every(page => page.build?.sourceRevision), 'every linked page names its build')
  const seedCalls = calls.length
  assert.ok(seedCalls > 0, 'first run seeds carried files')

  const again = await runPreviewIntegration(base)
  assert.equal(again.delivered, false)
  assert.equal(again.reason, 'tree unchanged')
  assert.equal(calls.length, seedCalls, 'no reseed while the served tree stands')

  retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'v2', { buildId: 'v2build-1' })
  const moved = await runPreviewIntegration(base)
  assert.equal(moved.delivered, true)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'a.html'), 'utf8'), /a v2/)
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), LANDING)
})

test('assembleStaticHalf stages the linked book under book/ with manifests at the half root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-int-static-'))
  const linked = join(root, 'linked')
  mkdirSync(join(linked, 'chapters'), { recursive: true })
  writeFileSync(join(linked, 'chapters', 'a.html'), '<html><h1>A</h1></html>')
  writeFileSync(join(linked, 'page-info.json'), '[]')
  const out = join(root, 'static')
  await assembleStaticHalf({ linkedBookDir: linked, servedStaticDir: null, staticDir: out, fetchImpl: seedFetch, log: () => {} })
  assert.equal(readFileSync(join(out, 'book', 'chapters', 'a.html'), 'utf8'), '<html><h1>A</h1></html>')
  assert.equal(readFileSync(join(out, 'page-info.json'), 'utf8'), '[]')
  assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), LANDING)
})

test('post-publish hook ignores non-members and a disabled switch', async () => {
  const h = harness()
  const previous = { ...process.env }
  try {
    process.env.TLDA_PREVIEW_INTEGRATION = '1'
    process.env.PROJECTS_DIR = h.projectsDir
    const skip = await refreshPreviewFromIntegration('not-a-member', { getProjectsDir: () => h.projectsDir, log: () => {} })
    assert.equal(skip.triggered, false)
    delete process.env.TLDA_PREVIEW_INTEGRATION
    const off = await refreshPreviewFromIntegration('a', { getProjectsDir: () => h.projectsDir, log: () => {} })
    assert.equal(off.triggered, false)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
  }
})
