import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { referenceArtifactOnBranch, retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { assembleStaticHalf, integrationItems, preparePreviewIntegration, readIntegrationArtifact, refreshPreviewFromIntegration, runPreviewIntegration } from './preview-integration.mjs'
import { createPreviewCopyReceiver } from '../routes/preview-copy.mjs'
import { injectBridge } from './html-injector.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const DIST = realpathSync(join(REPO, 'dist'))
const CONFIG = join(REPO, 'config', 'deployments', 'preview-store')

function writePage(dir, rel, title, body) {
  const path = join(dir, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`)
}

function fixtureCourse(root) {
  writeFileSync(join(root, 'index.qmd'), '# Course\n\n## Schedule\n\n| Date | Class |\n|---|---|\n| Th Oct 8 | [Alpha](chapters/a.qmd) |\n')
  writeFileSync(join(root, '_quarto.yml'), 'project:\n  type: book\nbook:\n  title: Course\n  chapters:\n    - index.qmd\n    - chapters/a.qmd\n    - chapters/b.qmd\n    - homework/hw.qmd\n')
  mkdirSync(join(root, 'chapters'), { recursive: true })
  writeFileSync(join(root, 'chapters', 'a.qmd'), '# Alpha\n')
  writeFileSync(join(root, 'chapters', 'b.qmd'), '# Beta\n')
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'generate-index.py'), 'from pathlib import Path\nprint(Path(__file__).with_name("book-spec.json").read_text())\n')
  writeFileSync(join(root, 'bin', 'book-spec.json'), JSON.stringify({
    version: 1,
    index: 'index.qmd',
    documents: ['index.qmd', 'chapters/a.qmd', 'chapters/b.qmd', 'homework/hw.qmd'],
    decks: [],
    assets: ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'],
    outputs: [
      { file: 'index.html', source: 'index.qmd' },
      { file: 'chapters/a.html', source: 'chapters/a.qmd' },
      { file: 'chapters/b.html', source: 'chapters/b.qmd' },
      { file: 'homework/hw.html', source: 'homework/hw.qmd' },
      { file: 'homework/hw-solutions.html', source: 'homework/hw.qmd', variant: 'solutions' },
    ],
  }))
  mkdirSync(join(root, 'homework', 'handouts'), { recursive: true })
  writeFileSync(join(root, 'homework', 'handouts', 'sample-handout.zip'), 'zip bytes')
  writeFileSync(join(root, 'homework', 'hw.qmd'), '---\ntitle: Homework\nready: true\nsolutions-ready: true\n---\n')
  mkdirSync(join(root, 'bin', 'landing'), { recursive: true })
  writeFileSync(join(root, 'bin', 'landing-fixture.html'), LANDING)
  writeFileSync(join(root, 'bin', 'landing-fixture.css'), CSS)
  writeFileSync(join(root, 'bin', 'render-landing-page.py'), [
    'import shutil',
    'import sys',
    'from pathlib import Path',
    'source = Path(__file__).parent',
    "args = [arg for arg in sys.argv[1:] if arg != '--cumulative']",
    'out = Path(args[1])',
    'out.mkdir(parents=True, exist_ok=True)',
    "(out / 'index.html').write_text((source / 'landing-fixture.html').read_text(), encoding='utf8')",
    "(out / 'css').mkdir(exist_ok=True)",
    "shutil.copyfile(source / 'landing-fixture.css', out / 'css' / 'site.css')",
    "print('rendered fixture landing')",
  ].join('\n') + '\n')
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
  for (const project of ['index', 'a', 'b', 'hw']) mkdirSync(join(projectsDir, project), { recursive: true })
  retainPage(storeRoot, 'index', 'index.qmd', 'v1')
  retainPage(storeRoot, 'a', 'chapters/a.qmd', 'v1')
  retainPage(storeRoot, 'b', 'chapters/b.qmd', 'v1-old', { buildId: 'oldbuild-1' })
  const second = retainPage(storeRoot, 'b', 'chapters/b.qmd', 'v1-new', { buildId: 'newbuild-1' })
  const homework = mkdtempSync(join(tmpdir(), 'tlda-preview-hw-'))
  writePage(homework, 'homework/hw.html', 'Homework template', 'template')
  writePage(homework, 'homework/hw-solutions.html', 'Homework solutions', 'solutions')
  try {
    retainArtifact({ project: 'hw', root: 'homework/hw.qmd', branch: 'main', fromDir: homework, sourceRevision: 'a'.repeat(40), storeRoot })
  } finally {
    rmSync(homework, { recursive: true, force: true })
  }
  return { root, courseDir, projectsDir, storeRoot, staticDir, second }
}

const LANDING = '<html><head><title>Course</title><link rel="stylesheet" href="css/site.css"></head>'
  + '<body><table><tbody><tr><td>Day</td><td><a href="book/chapters/a.html">Alpha</a> '
  + '<a href="book/homework/handouts/sample-handout.zip">Download</a> '
  + '<a href="book/homework/handouts/missing-handout.zip">Missing download</a> '
  + '<a href="book/chapters/not-ready.html">Future</a></td></tr></tbody></table></body></html>'
const CSS = 'body{margin:0}'

test('integration items keep paired homework outputs on the master project', async () => {
  const { projectsDir } = harness()
  const { items, skipped, outputs } = integrationItems({
    documents: ['index.qmd', 'chapters/a.qmd', 'homework/hw.qmd'],
    decks: [],
    assets: ['homework/handouts/sample-handout.zip'],
    outputs: [
      { file: 'homework/hw.html', source: 'homework/hw.qmd' },
      { file: 'homework/hw-solutions.html', source: 'homework/hw.qmd', variant: 'solutions' },
    ],
  }, projectsDir)
  assert.deepEqual(items.map(item => item.project).sort(), ['a', 'hw', 'index'])
  assert.equal(skipped.length, 0)
  assert.deepEqual(outputs.map(({ file, source, variant }) => ({ file, source, variant })), [
    { file: 'homework/hw.html', source: 'homework/hw.qmd', variant: undefined },
    { file: 'homework/hw-solutions.html', source: 'homework/hw.qmd', variant: 'solutions' },
  ])
  assert.deepEqual(integrationItems({ assets: ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'] }, projectsDir).assets, ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'])
})

test('preview selects only ready homework outputs while a direct build links both', () => {
  const { storeRoot } = harness()
  const item = { project: 'hw', root: 'homework/hw.qmd', branch: 'main' }
  const selected = join(mkdtempSync(join(tmpdir(), 'tlda-book-selected-')), 'book')
  const preview = linkBook({
    project: 'course-publication', items: [item], declaredRoots: [item.root],
    outputs: [{ file: 'homework/hw.html', source: item.root }],
    into: selected, storeRoot, log: () => {},
  })
  assert.equal(existsSync(join(selected, 'homework/hw.html')), true)
  assert.equal(existsSync(join(selected, 'homework/hw-solutions.html')), false)
  assert.deepEqual(preview.pages.map(page => page.file), ['homework/hw.html'])

  const direct = join(mkdtempSync(join(tmpdir(), 'tlda-book-direct-')), 'book')
  const local = linkBook({
    project: 'homework-project', items: [item], declaredRoots: [item.root],
    into: direct, storeRoot, log: () => {},
  })
  assert.equal(existsSync(join(direct, 'homework/hw-solutions.html')), true)
  assert.deepEqual(local.pages.map(page => page.file), ['homework/hw.html', 'homework/hw-solutions.html'])
  assert.equal(local.pages.find(page => page.variant === 'solutions')?.source.file, item.root)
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

test('preparation passes the same inspected immutable member builds and declared outputs to the linker', async t => {
  const h = harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = JSON.parse(readFileSync(join(h.courseDir, 'bin/book-spec.json'), 'utf8'))
  spec.indexText = '# Prepared full schedule\n'
  const prepared = await preparePreviewIntegration({ ...h, spec })
  assert.equal(prepared.spec, spec)
  assert.equal(prepared.spec.indexText, '# Prepared full schedule\n')
  assert.equal(prepared.items.length, 4)
  const beta = prepared.items.find(item => item.project === 'b')
  assert.equal(beta.buildId, 'newbuild-1')

  retainPage(h.storeRoot, 'b', 'chapters/b.qmd', 'after preparation', { buildId: 'after-preparation' })
  const result = linkBook({ project: 'course-publication', items: prepared.items,
    declaredRoots: prepared.items.map(item => item.root), outputs: prepared.outputs,
    into: join(h.root, 'linked'), storeRoot: h.storeRoot, log: () => {} })
  assert.equal(result.pages.find(page => page.source.file === 'chapters/b.qmd').build.buildId, 'newbuild-1')
  assert.doesNotMatch(readFileSync(join(h.root, 'linked/chapters/b.html'), 'utf8'), /after preparation/)
  const next = await preparePreviewIntegration({ ...h, spec })
  assert.equal(next.items.find(item => item.project === 'b').buildId, 'after-preparation')
  await assert.rejects(preparePreviewIntegration({ ...h, spec, sourceBindings: {} }), /not both/)
})

test('preparation carries cross-branch and newest-retained choices without rereading a missing selection', async t => {
  const h = harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = { documents: ['chapters/b.qmd'], outputs: [{ source: 'chapters/b.qmd', file: 'chapters/b.html' }] }
  const bRoots = join(h.storeRoot, '.build-artifacts/b/main')
  rmSync(join(bRoots, readdirSync(bRoots)[0], 'selected.json'))
  const newest = await preparePreviewIntegration({ ...h, spec })
  assert.equal(newest.items[0].buildId, 'newbuild-1')
  const linked = linkBook({ project: 'course-publication', items: newest.items, declaredRoots: ['chapters/b.qmd'],
    outputs: newest.outputs, into: join(h.root, 'newest'), storeRoot: h.storeRoot, log: () => {} })
  assert.equal(linked.pages[0].build.buildId, 'newbuild-1')

  retainArtifact({ project: 'b', root: 'chapters/b.qmd', branch: 'reviewed', fromDir: join(h.root, 'newest'),
    buildId: 'reviewed-build', sourceRevision: 'b'.repeat(40), storeRoot: h.storeRoot })
  referenceArtifactOnBranch({ project: 'b', root: 'chapters/b.qmd', fromBranch: 'reviewed', toBranch: 'main', storeRoot: h.storeRoot })
  const referenced = await preparePreviewIntegration({ ...h, spec })
  assert.equal(referenced.items[0].branch, 'reviewed')
  const carried = linkBook({ project: 'course-publication', items: referenced.items, declaredRoots: ['chapters/b.qmd'],
    outputs: referenced.outputs, into: join(h.root, 'referenced'), storeRoot: h.storeRoot, log: () => {} })
  assert.equal(carried.pages[0].build.buildId, 'reviewed-build')
})

test('static half regenerates the landing, carries selected outputs and zips, and logs missing targets', async t => {
  assert.ok(existsSync(join(DIST, 'index.html')), 'run the client build before this integration test')
  const h = harness()
  const homeworkArtifact = readIntegrationArtifact('hw', 'homework/hw.qmd', 'main', h.storeRoot).entry
  rmSync(join(homeworkArtifact.output, 'homework', 'hw-solutions.html'))
  const quartoPath = join(h.courseDir, '_quarto.yml')
  writeFileSync(quartoPath, readFileSync(quartoPath, 'utf8')
    .replace('    - chapters/b.qmd\n', '    - chapters/b.qmd\n    - chapters/no-project.qmd\n    - chapters/no-artifact.qmd\n'))
  const specPath = join(h.courseDir, 'bin', 'book-spec.json')
  const spec = JSON.parse(readFileSync(specPath, 'utf8'))
  spec.documents.push('chapters/no-project.qmd', 'chapters/no-artifact.qmd')
  spec.documents.push('homework/homework-descriptive.solutions.qmd')
  spec.outputs.push({
    file: 'homework/homework-descriptive-solutions.html',
    source: 'homework/homework-descriptive.solutions.qmd',
    variant: 'solutions',
  })
  writeFileSync(specPath, JSON.stringify(spec))
  writeFileSync(join(h.courseDir, 'chapters', 'no-project.qmd'), '# No project\n')
  writeFileSync(join(h.courseDir, 'chapters', 'no-artifact.qmd'), '# No artifact\n')
  mkdirSync(join(h.projectsDir, 'no-artifact'))
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir: h.staticDir, secret: 'shhh', isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/api/preview-copy`
  const logs = []
  const base = {
    courseDir: h.courseDir, projectsDir: h.projectsDir, storeRoot: h.storeRoot,
    staticDir: h.staticDir, distDir: DIST, configDir: CONFIG,
    receiverUrl: url, secret: 'shhh', statePath: join(h.root, 'state.json'),
    log: line => logs.push(line),
  }
  const first = await runPreviewIntegration(base)
  assert.equal(first.delivered, true)
  assert.equal(first.members, 4)
  assert.ok(logs.includes('[preview-integration] not carried: homework/hw-solutions.html'))
  assert.ok(logs.includes('[preview-integration] not carried: homework/homework-descriptive-solutions.html'))
  assert.ok(first.skipped.some(item => item.source === 'homework/hw-solutions.html' && item.reason === 'declared output missing'))
  assert.ok(first.skipped.some(item => item.source === 'homework/homework-descriptive-solutions.html' && item.reason === 'declared output missing'))
  assert.ok(logs.includes('[preview-integration] skipped chapters/no-project.qmd: no member project no-project'))
  assert.ok(logs.includes('[preview-integration] skipped chapters/no-artifact.qmd: no retained artifact'))
  assert.ok(logs.includes('[preview-integration] skipped homework/handouts/missing-handout.zip: asset missing'))
  assert.ok(logs.includes('[preview-integration] landing link not carried: book/homework/handouts/missing-handout.zip'))
  assert.ok(logs.includes('[preview-integration] landing link not carried: book/chapters/not-ready.html'))
  assert.ok(first.skipped.some(item => item.source === 'homework/handouts/missing-handout.zip' && item.reason === 'asset missing'))
  assert.deepEqual(first.landingLinksNotCarried.sort(), [
    'book/chapters/not-ready.html',
    'book/homework/handouts/missing-handout.zip',
  ])
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), injectBridge(LANDING, '', '', { publication: true }))
  assert.equal(readFileSync(join(h.staticDir, 'static', 'css', 'site.css'), 'utf8'), CSS)
  assert.equal(readFileSync(join(h.staticDir, 'static', 'book', 'homework', 'handouts', 'sample-handout.zip'), 'utf8'), 'zip bytes')
  const appChapter = readFileSync(join(h.staticDir, 'app', 'book', 'chapters', 'a.html'), 'utf8')
  assert.match(appChapter, /app\.html\?location=book%2Fchapters%2Fa\.html/, 'plain hosts carry the existing shell-entry route')
  assert.doesNotMatch(appChapter, /a v1/, 'the app entry carries no second chapter content')
  assert.ok(existsSync(join(h.staticDir, 'static', 'book', 'homework', 'hw.html')))
  assert.equal(existsSync(join(h.staticDir, 'static', 'book', 'homework', 'hw-solutions.html')), false)
  assert.equal(existsSync(join(h.staticDir, 'app', 'book', 'homework', 'hw-solutions.html')), false)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'a.html'), 'utf8'), /a v1/)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'b.html'), 'utf8'), /v1-new/)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'index.html'), 'utf8'), /url=\.\.\/index\.html/, 'chapter back links go to the one landing on plain hosts too')
  assert.ok(existsSync(join(h.staticDir, 'index.html')))
  const manifest = JSON.parse(readFileSync(join(h.staticDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.documents['qtm285-book'].pages, 4)
  const pageInfo = JSON.parse(readFileSync(join(h.staticDir, 'static', 'page-info.json'), 'utf8'))
  assert.ok(pageInfo.filter(page => page.file !== 'index.html').every(page => page.build?.sourceRevision), 'every retained member names its build')
  assert.equal(pageInfo[0].file, 'index.html', 'the first page is the reviewed static landing')
  assert.equal(pageInfo[0].build, undefined, 'the landing must not claim the retired index render produced it')
  assert.equal(pageInfo.find(page => page.file === 'homework/hw-solutions.html'), undefined)
  const appPages = JSON.parse(readFileSync(join(h.staticDir, 'app', 'page-info.json'), 'utf8'))
  assert.deepEqual(appPages, pageInfo, 'app and static name the same content')
  const rootPages = JSON.parse(readFileSync(join(h.staticDir, 'page-info.json'), 'utf8'))
  assert.deepEqual(rootPages.map(page => page.file), pageInfo.map(page => `static/${page.file}`))
  const physicalManifest = JSON.parse(readFileSync(join(h.staticDir, 'document-manifest.json'), 'utf8'))
  assert.deepEqual(physicalManifest.pages.map(page => page.file), rootPages.map(page => page.file), 'plain hosts read the same publication metadata without rebuilding it at post')
  assert.equal(existsSync(join(h.staticDir, 'app', 'course-app-spec.json')), false)

  const again = await runPreviewIntegration(base)
  assert.equal(again.delivered, false)
  assert.equal(again.reason, 'tree unchanged')
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), injectBridge(LANDING, '', '', { publication: true }))

  retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'v2', { buildId: 'v2build-1' })
  const updatedLanding = LANDING.replace('>Alpha</a>', '>Current Alpha</a>')
  writeFileSync(join(h.courseDir, 'bin', 'landing-fixture.html'), updatedLanding)
  const moved = await runPreviewIntegration(base)
  assert.equal(moved.delivered, true)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'a.html'), 'utf8'), /a v2/)
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), injectBridge(updatedLanding, '', '', { publication: true }))
  assert.deepEqual(JSON.parse(readFileSync(join(h.staticDir, 'app', 'page-info.json'), 'utf8')), JSON.parse(readFileSync(join(h.staticDir, 'static', 'page-info.json'), 'utf8')))
})

test('assembleStaticHalf stages the linked book under book/ with manifests at the half root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-int-static-'))
  const linked = join(root, 'linked')
  mkdirSync(join(linked, 'chapters'), { recursive: true })
  writeFileSync(join(linked, 'chapters', 'a.html'), '<html><h1>A</h1></html>')
  writeFileSync(join(linked, 'page-info.json'), '[]')
  const out = join(root, 'static')
  const courseDir = join(root, 'course')
  mkdirSync(courseDir, { recursive: true })
  fixtureCourse(courseDir)
  await assembleStaticHalf({ linkedBookDir: linked, courseDir, staticDir: out, log: () => {} })
  assert.equal(readFileSync(join(out, 'book', 'chapters', 'a.html'), 'utf8'), '<html><h1>A</h1></html>')
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'page-info.json'), 'utf8')), [])
  assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), LANDING)
})

test('cumulative static assembly preserves issued bytes and page metadata before preview', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-cumulative-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const previous = join(root, 'previous')
  const linked = join(root, 'linked')
  const courseDir = join(root, 'course')
  const out = join(root, 'staging')
  mkdirSync(courseDir, { recursive: true })
  fixtureCourse(courseDir)
  writePage(previous, 'book/chapters/issued.html', 'Issued', 'Previously reviewed')
  writePage(previous, 'book/chapters/a.html', 'Alpha old', 'Previous Alpha')
  writeFileSync(join(previous, 'book', 'recorded-asset.svg'), '<svg>recording asset</svg>')
  const issued = { file: 'book/chapters/issued.html', width: 1041, height: 1000, source: { file: 'chapters/issued.qmd' }, build: { buildId: 'issued-build' } }
  writeFileSync(join(previous, 'page-info.json'), JSON.stringify([issued, { file: 'book/chapters/a.html', width: 1041, height: 1000 }]))
  const issuedBytes = readFileSync(join(previous, issued.file), 'utf8')
  writePage(linked, 'chapters/a.html', 'Alpha', 'Current Alpha')
  writeFileSync(join(linked, 'page-info.json'), JSON.stringify([{ file: 'chapters/a.html', width: 1041, height: 1000, build: { buildId: 'ready-build' } }]))

  const result = await assembleStaticHalf({ linkedBookDir: linked, courseDir, staticDir: out, previousStaticDir: previous })

  assert.equal(readFileSync(join(out, issued.file), 'utf8'), issuedBytes)
  assert.equal(readFileSync(join(out, 'book', 'recorded-asset.svg'), 'utf8'), '<svg>recording asset</svg>')
  assert.deepEqual(result.pages.find(page => page.file === issued.file), issued)
  assert.equal(result.pages.find(page => page.file === 'book/chapters/a.html').build.buildId, 'ready-build')
  assert.match(readFileSync(join(out, 'book', 'chapters', 'a.html'), 'utf8'), /Current Alpha/)
  assert(result.toc.some(entry => entry.title === 'Issued' && entry.page === 1))
  assert.equal(readFileSync(join(previous, issued.file), 'utf8'), issuedBytes)
  await assert.rejects(assembleStaticHalf({ linkedBookDir: linked, courseDir, staticDir: previous, previousStaticDir: previous }), /separate previous and staging/)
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

test('bound post-publish hook refreshes a now-unready input through its explicit installer', async t => {
  const h = harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const previous = { ...process.env }
  try {
    process.env.TLDA_PREVIEW_INTEGRATION = '1'
    process.env.TLDA_PREVIEW_ARTIFACT_STORE = h.storeRoot
    delete process.env.TLDA_STATIC_DIR
    delete process.env.TLDA_PREVIEW_DESTINATION
    // No receiver is available. This branch must use only the explicit callback.
    process.env.TLDA_PREVIEW_HOST = 'http://receiver.invalid'
    const spec = JSON.parse(readFileSync(join(h.courseDir, 'bin/book-spec.json'), 'utf8'))
    spec.documents = spec.documents.filter(source => source !== 'chapters/b.qmd')
    spec.outputs = spec.outputs.filter(output => output.source !== 'chapters/b.qmd')
    spec.indexText = '# Full schedule, with Beta unlinked\n'
    spec.sourceDependencies = ['index.qmd', 'chapters/a.qmd', 'chapters/b.qmd', 'homework/hw.qmd']
    writeFileSync(join(h.courseDir, 'bin/book-spec.json'), JSON.stringify(spec))
    let bindingReads = 0
    const installed = []
    const options = { getProjectsDir: () => h.projectsDir, log: () => {},
      getSourceBindings: () => { bindingReads++; return { index: { sourceDir: h.courseDir, documentRoots: ['index.qmd'] } } },
      publishPrepared: async prepared => {
        installed.push(prepared)
        return { delivered: false, reason: 'preparation checked only', members: prepared.items.length }
      } }
    const result = await refreshPreviewFromIntegration('b', options)
    assert.equal(result.triggered, true)
    assert.equal(result.delivered, false)
    assert.equal(bindingReads, 1)
    assert.equal(installed.length, 1)
    assert.equal(installed[0].spec.indexText, spec.indexText)
    assert.equal(installed[0].items.some(item => item.project === 'b'), false)
    assert.equal(installed[0].courseDir, h.courseDir)
    const unrelated = await refreshPreviewFromIntegration('unrelated', options)
    assert.equal(unrelated.triggered, false)
    assert.equal(installed.length, 1)
    const noInstaller = await refreshPreviewFromIntegration('b', { ...options, publishPrepared: null })
    assert.equal(noInstaller.triggered, false)
    assert.match(noInstaller.reason, /receiver is not a fallback/)
    const noBindings = await refreshPreviewFromIntegration('b', { ...options, getSourceBindings: () => null })
    assert.equal(noBindings.delivered, false)
    assert.match(noBindings.error, /refusing a local-source fallback/)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
  }
})
