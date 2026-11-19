import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { referenceArtifactOnBranch, retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { assembleStaticHalf, instrumentStaticHalfOffLoop, integrationItems, preparePreviewIntegration, readIntegrationArtifact, refreshPreviewFromIntegration, runPreviewIntegration } from './preview-integration.mjs'
import { createPreviewCopyReceiver } from '../routes/preview-copy.mjs'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { previewManifest } from './publish-copy.mjs'
import { classroomDeliveryCache, classroomDeliveryPath } from './classroom-delivery.mjs'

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

async function retainPage(storeRoot, project, root, body, { buildId = null, sourceRevision = 'a'.repeat(40) } = {}) {
  const from = mkdtempSync(join(tmpdir(), 'tlda-preview-int-fix-'))
  const page = root.replace(/\.qmd$/i, '.html')
  writePage(from, page, `${project} ${body}`, body)
  try {
    return await retainArtifact({ project, root, branch: 'main', fromDir: from, sourceRevision, storeRoot, buildId })
  } finally {
    rmSync(from, { recursive: true, force: true })
  }
}

async function harness() {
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
  await retainPage(storeRoot, 'index', 'index.qmd', 'v1')
  await retainPage(storeRoot, 'a', 'chapters/a.qmd', 'v1')
  await retainPage(storeRoot, 'b', 'chapters/b.qmd', 'v1-old', { buildId: 'oldbuild-1' })
  const second = await retainPage(storeRoot, 'b', 'chapters/b.qmd', 'v1-new', { buildId: 'newbuild-1' })
  const homework = mkdtempSync(join(tmpdir(), 'tlda-preview-hw-'))
  writePage(homework, 'homework/hw.html', 'Homework template', 'template')
  writePage(homework, 'homework/hw-solutions.html', 'Homework solutions', 'solutions')
  try {
    await retainArtifact({ project: 'hw', root: 'homework/hw.qmd', branch: 'main', fromDir: homework, sourceRevision: 'a'.repeat(40), storeRoot })
    // The delivery integration consumes completed classroom output. These
    // assembly tests do not invoke a course's real Quarto generator.
    const request = { cacheRoot: classroomDeliveryCache(staticDir), project: 'hw', root: 'homework/hw.qmd', sourceRevision: 'a'.repeat(40) }
    const cache = classroomDeliveryPath(request)
    mkdirSync(cache, { recursive: true })
    cpSync(homework, join(cache, 'output'), { recursive: true })
    rmSync(join(cache, 'output/homework/hw-solutions.html'))
    writeFileSync(join(cache, 'checked.json'), JSON.stringify(request))
  } finally {
    rmSync(homework, { recursive: true, force: true })
  }
  return { root, courseDir, projectsDir, storeRoot, staticDir, second }
}

async function firstWatcherPass(h, base) {
  // This pass includes a fresh linker worker and the full installed client
  // bundle. On a contended host the copy alone can exceed 30 seconds; keep
  // a bounded completion check without turning it into a throughput test.
  const timeoutMs = 90000
  const source = join(h.projectsDir, 'index/source')
  if (!existsSync(source)) symlinkSync(h.courseDir, source)
  const env = { ...process.env, PROJECTS_DIR: h.projectsDir, TLDA_PREVIEW_ARTIFACT_STORE: h.storeRoot,
    TLDA_STATIC_DIR: h.staticDir, TLDA_PREVIEW_DESTINATION: base.configDir,
    TLDA_PREVIEW_HOST: base.receiverUrl.replace(/\/api\/preview-copy$/, ''),
    TLDA_PREVIEW_COPY_SECRET: base.secret, TLDA_PREVIEW_STATE: base.statePath }
  delete env.TLDA_PREVIEW_SOURCE_BINDINGS
  delete env.TLDA_PREVIEW_PUBLICATION_DESTINATION
  const child = spawn(process.execPath, [join(REPO, 'bin/preview-integration-watch.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = '', error = '', matched = false
  child.stdout.on('data', bytes => {
    output += bytes
    if (output.includes('[preview-integration-watch] pass:')) { matched = true; child.kill('SIGTERM') }
  })
  child.stderr.on('data', bytes => { error += bytes })
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`watcher did not finish its first pass within ${timeoutMs}ms:\nstdout:\n${output}\nstderr:\n${error}`)) }, timeoutMs)
    child.once('error', fail => { clearTimeout(timeout); reject(fail) })
    child.once('close', () => { clearTimeout(timeout); resolve() })
  })
  assert.equal(matched, true, error)
  return output
}

test('direct Preview carries an unready lesson from its retained build without its solution page', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = JSON.parse(readFileSync(join(h.courseDir, 'bin/book-spec.json'), 'utf8'))
  spec.outputs = spec.outputs.filter(output => output.source !== 'homework/hw.qmd')
  spec.previewRoots = ['homework/hw.qmd']
  const prepared = await preparePreviewIntegration({ ...h, spec })
  assert.ok(prepared.outputs.some(output => output.source === 'homework/hw.qmd' && output.file === 'homework/hw.html'))
  assert.ok(!prepared.outputs.some(output => output.file === 'homework/hw-solutions.html'))
  assert.equal(readFileSync(join(h.storeRoot, '.build-artifacts/hw/main/homework_hw.qmd', prepared.items.find(item => item.project === 'hw').buildId, 'output/homework/hw-solutions.html'), 'utf8').includes('solutions'), true,
    'the negative is selection, not missing solution bytes')
})

test('a Preview item whose retained build has no student page is left out, and the other items still deliver', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = JSON.parse(readFileSync(join(h.courseDir, 'bin/book-spec.json'), 'utf8'))
  spec.outputs = spec.outputs.filter(output => output.source !== 'homework/hw.qmd')
  spec.previewRoots = ['homework/hw.qmd']
  const builds = join(h.storeRoot, '.build-artifacts/hw/main/homework_hw.qmd')
  for (const buildId of readdirSync(builds).filter(name => name !== 'selected.json')) rmSync(join(builds, buildId, 'output/homework/hw.html'), { force: true })
  const prepared = await preparePreviewIntegration({ ...h, spec })
  assert.ok(!prepared.items.some(item => item.project === 'hw'), 'the solutions-only item is not linked')
  assert.ok(!prepared.outputs.some(output => output.source === 'homework/hw.qmd'))
  assert.ok(prepared.skipped.some(item => item.root === 'homework/hw.qmd' && /has no student page/.test(item.reason)))
  assert.ok(prepared.items.some(item => item.project === 'a'), 'other items are still linked')
})

test('every static assembly withholds a carried or newly selected handout page that carries a solution', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-withhold-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const previous = join(root, 'previous')
  const linked = join(root, 'linked')
  const courseDir = join(root, 'course')
  const out = join(root, 'staging')
  mkdirSync(courseDir, { recursive: true })
  fixtureCourse(courseDir)
  const solution = '<div class="callout callout-style-simple callout-solution no-icon callout-titled"><p>Answer</p></div>'
  writePage(previous, 'book/exams/midterm-1.html', 'Midterm', 'Is your coworker right? Explain.')
  writeFileSync(join(previous, 'book/exams/midterm-1.html'), readFileSync(join(previous, 'book/exams/midterm-1.html'), 'utf8').replace('</body>', `${solution}</body>`))
  writePage(previous, 'book/chapters/issued.html', 'Issued', 'Previously reviewed')
  writeFileSync(join(previous, 'page-info.json'), JSON.stringify([
    { file: 'book/exams/midterm-1.html', width: 1041, height: 1000 },
    { file: 'book/chapters/issued.html', width: 1041, height: 1000 },
  ]))
  writePage(linked, 'homework/hw.html', 'Homework', 'Question.')
  writeFileSync(join(linked, 'homework/hw.html'), readFileSync(join(linked, 'homework/hw.html'), 'utf8').replace('</body>', `${solution}</body>`))
  writePage(linked, 'chapters/a.html', 'Alpha', 'Current Alpha')
  writeFileSync(join(linked, 'page-info.json'), JSON.stringify([
    { file: 'homework/hw.html', width: 1041, height: 1000 },
    { file: 'chapters/a.html', width: 1041, height: 1000 },
  ]))
  const logs = []
  const result = await assembleStaticHalf({ linkedBookDir: linked, courseDir, staticDir: out, previousStaticDir: previous, log: line => logs.push(line) })
  assert.equal(existsSync(join(out, 'book/exams/midterm-1.html')), false, 'a carried leaking page is withheld on a refresh')
  assert.equal(existsSync(join(out, 'book/homework/hw.html')), false, 'a newly selected leaking page is withheld')
  assert.deepEqual(result.pages.map(page => page.file).sort(), ['book/chapters/a.html', 'book/chapters/issued.html'])
  assert.match(logs.join('\n'), /withheld book\/exams\/midterm-1\.html/)
  assert.match(logs.join('\n'), /withheld book\/homework\/hw\.html/)
})

test('a handout the linked item\'s retained build produced comes from that build, not the course checkout', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = JSON.parse(readFileSync(join(h.courseDir, 'bin/book-spec.json'), 'utf8'))
  const { entry } = readIntegrationArtifact('hw', 'homework/hw.qmd', 'main', h.storeRoot)
  mkdirSync(join(entry.output, 'homework', 'handouts'), { recursive: true })
  writeFileSync(join(entry.output, 'homework', 'handouts', 'missing-handout.zip'), 'built zip')
  writeFileSync(join(entry.output, 'homework', 'handouts', 'sample-handout.zip'), 'newer built zip')
  const prepared = await preparePreviewIntegration({ ...h, spec })
  assert.deepEqual(prepared.assets.map(asset => [asset.path, asset.from ? 'build' : 'course']), [
    ['homework/handouts/sample-handout.zip', 'build'],
    ['homework/handouts/missing-handout.zip', 'build'],
  ])
  const linked = join(h.root, 'linked')
  writePage(linked, 'chapters/a.html', 'Alpha', 'Current Alpha')
  writeFileSync(join(linked, 'page-info.json'), JSON.stringify([{ file: 'chapters/a.html', width: 1041, height: 1000 }]))
  const out = join(h.root, 'static-out')
  const half = await assembleStaticHalf({ linkedBookDir: linked, courseDir: h.courseDir, assets: prepared.assets, staticDir: out })
  assert.equal(readFileSync(join(out, 'book/homework/handouts/missing-handout.zip'), 'utf8'), 'built zip')
  assert.equal(readFileSync(join(out, 'book/homework/handouts/sample-handout.zip'), 'utf8'), 'newer built zip')
  assert.equal(half.skippedAssets.length, 0)
})

const LANDING = '<html><head><title>Course</title><link rel="stylesheet" href="css/site.css"></head>'
  + '<body><table><tbody><tr><td>Day</td><td><a href="book/chapters/a.html">Alpha</a> '
  + '<a href="book/homework/handouts/sample-handout.zip">Download</a> '
  + '<a href="book/homework/handouts/missing-handout.zip">Missing download</a> '
  + '<a href="book/chapters/not-ready.html">Future</a></td></tr></tbody></table></body></html>'
const CSS = 'body{margin:0}'

test('integration items keep paired homework outputs on the master project', async () => {
  const { projectsDir } = await harness()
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

test('preview selects only ready homework outputs while a direct build links both', async () => {
  const { storeRoot } = await harness()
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
  // Authoring shows the homework once, as the whole assignment; both renders
  // stay on disk for links into either.
  assert.equal(existsSync(join(direct, 'homework/hw-solutions.html')), true)
  assert.equal(existsSync(join(direct, 'homework/hw.html')), true)
  assert.deepEqual(local.pages.map(page => page.file), ['homework/hw-solutions.html'])
  assert.equal(local.pages[0].variant, 'solutions')
  assert.equal(local.pages[0].source.file, item.root)
  const toc = JSON.parse(readFileSync(join(direct, 'toc.json'), 'utf8'))
  assert.equal(toc.filter(row => row.level === 'chapter' || row.level === 'part').length, 1)
})

test('artifact choice is selected, else newest retained, else none', async () => {
  const { storeRoot } = await harness()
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
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = JSON.parse(readFileSync(join(h.courseDir, 'bin/book-spec.json'), 'utf8'))
  spec.indexText = '# Prepared full schedule\n'
  const prepared = await preparePreviewIntegration({ ...h, spec })
  assert.equal(prepared.spec, spec)
  assert.equal(prepared.spec.indexText, '# Prepared full schedule\n')
  assert.equal(prepared.items.length, 4)
  const beta = prepared.items.find(item => item.project === 'b')
  assert.equal(beta.buildId, 'newbuild-1')

  await retainPage(h.storeRoot, 'b', 'chapters/b.qmd', 'after preparation', { buildId: 'after-preparation' })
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
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const spec = { documents: ['chapters/b.qmd'], outputs: [{ source: 'chapters/b.qmd', file: 'chapters/b.html' }] }
  const bRoots = join(h.storeRoot, '.build-artifacts/b/main')
  rmSync(join(bRoots, readdirSync(bRoots)[0], 'selected.json'))
  const newest = await preparePreviewIntegration({ ...h, spec })
  assert.equal(newest.items[0].buildId, 'newbuild-1')
  const linked = linkBook({ project: 'course-publication', items: newest.items, declaredRoots: ['chapters/b.qmd'],
    outputs: newest.outputs, into: join(h.root, 'newest'), storeRoot: h.storeRoot, log: () => {} })
  assert.equal(linked.pages[0].build.buildId, 'newbuild-1')

  await retainArtifact({ project: 'b', root: 'chapters/b.qmd', branch: 'reviewed', fromDir: join(h.root, 'newest'),
    buildId: 'reviewed-build', sourceRevision: 'b'.repeat(40), storeRoot: h.storeRoot })
  await referenceArtifactOnBranch({ project: 'b', root: 'chapters/b.qmd', fromBranch: 'reviewed', toBranch: 'main', storeRoot: h.storeRoot })
  const referenced = await preparePreviewIntegration({ ...h, spec })
  assert.equal(referenced.items[0].branch, 'reviewed')
  const carried = linkBook({ project: 'course-publication', items: referenced.items, declaredRoots: ['chapters/b.qmd'],
    outputs: referenced.outputs, into: join(h.root, 'referenced'), storeRoot: h.storeRoot, log: () => {} })
  assert.equal(carried.pages[0].build.buildId, 'reviewed-build')
})

test('a failed homework derivation preserves its previous checked page while another item advances', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir: h.staticDir, secret: 'shhh', isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const logs = []
  const base = { courseDir: h.courseDir, projectsDir: h.projectsDir, storeRoot: h.storeRoot,
    staticDir: h.staticDir, distDir: DIST, configDir: CONFIG,
    receiverUrl: `http://127.0.0.1:${server.address().port}/api/preview-copy`, secret: 'shhh',
    statePath: join(h.root, 'state.json'), log: line => logs.push(line) }
  assert.equal((await runPreviewIntegration(base)).delivered, true)
  const previous = readFileSync(join(h.staticDir, 'static/book/homework/hw.html'), 'utf8')
  const cache = classroomDeliveryPath({ cacheRoot: classroomDeliveryCache(h.staticDir), project: 'hw',
    root: 'homework/hw.qmd', sourceRevision: 'a'.repeat(40) })
  writeFileSync(join(cache, 'checked.json'), '{broken receipt')
  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'changed chapter', { sourceRevision: 'c'.repeat(40) })
  const next = await runPreviewIntegration(base)
  assert.equal(next.delivered, true)
  assert.match(readFileSync(join(h.staticDir, 'static/book/chapters/a.html'), 'utf8'), /changed chapter/)
  assert.equal(readFileSync(join(h.staticDir, 'static/book/homework/hw.html'), 'utf8'), previous)
  assert.ok(next.skipped.some(item => item.root === 'homework/hw.qmd' && item.reason.includes('student derivation unavailable')))
  assert.ok(logs.some(line => line.includes('keeping the previous checked page')))
})

test('static half regenerates the landing, carries selected outputs and zips, and logs missing targets', async t => {
  assert.ok(existsSync(join(DIST, 'index.html')), 'run the client build before this integration test')
  const h = await harness()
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
  const pending = await runPreviewIntegration({ ...base, selectionChangeOnly: true })
  assert.equal(pending.delivered, false, 'automatic startup must not publish without an established input baseline')
  assert.equal(pending.pending, true)
  assert.equal(existsSync(base.statePath), false, 'missing baseline is not recorded as already handled')
  assert.equal(existsSync(join(h.staticDir, 'index.html')), false)
  assert.match(await firstWatcherPass(h, base), /input baseline unknown/)
  assert.equal(existsSync(base.statePath), false)
  assert.equal(existsSync(join(h.staticDir, 'index.html')), false)

  const deployed = { revision: 'a'.repeat(40), configuration: [] }
  const first = await runPreviewIntegration({ ...base, appIdentity: deployed })
  assert.equal(first.delivered, true)
  assert.equal(first.members, 4)
  const establishedState = readFileSync(base.statePath, 'utf8')
  assert.match(JSON.parse(establishedState).handledInputFingerprint, /^[a-f0-9]{64}$/)
  const restarted = await runPreviewIntegration({ ...base, selectionChangeOnly: true, appIdentity: deployed,
    distDir: '/absent-dist-control', configDir: '/absent-config-control' })
  assert.equal(restarted.reason, 'inputs unchanged', 'a restart with the same app and configuration does not assemble or send')
  assert.equal(readFileSync(base.statePath, 'utf8'), establishedState)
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
  assert.match(appChapter, /app\.html\?location=static%2Fbook%2Fchapters%2Fa\.html/, 'plain hosts carry the existing shell-entry route')
  assert.match(appChapter, /location\.replace\([^)]*\+window\.location\.hash\)/, 'redirect stub preserves slide/section hash fragments')
  assert.match(readFileSync(join(h.staticDir, 'app', 'book', 'index.html'), 'utf8'), /app\.html\?location=static%2Findex\.html/)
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

  const beforeAgain = await previewManifest(h.staticDir)
  const again = await runPreviewIntegration(base)
  const afterAgain = await previewManifest(h.staticDir)
  const priorHashes = new Map(beforeAgain.files.map(file => [file.path, file.sha256]))
  assert.deepEqual(afterAgain.files.filter(file => priorHashes.get(file.path) !== file.sha256).map(file => file.path), [], 'an unchanged refresh changes no bytes')
  assert.equal(again.delivered, false)
  assert.equal(again.reason, 'tree unchanged')
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), injectBridge(LANDING, '', '', { publication: true }))

  // Stored delivery metadata alone must not certify a different live tree.
  const currentEntry = join(h.staticDir, 'app/book/chapters/a.html')
  const correctEntry = readFileSync(currentEntry, 'utf8')
  writeFileSync(currentEntry, 'different accepted tree control')
  const explicitRepair = await runPreviewIntegration(base)
  assert.equal(explicitRepair.delivered, true)
  assert.equal(readFileSync(currentEntry, 'utf8'), correctEntry)

  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'v2', { buildId: 'v2build-1' })
  const updatedLanding = LANDING.replace('>Alpha</a>', '>Current Alpha</a>')
  writeFileSync(join(h.courseDir, 'bin', 'landing-fixture.html'), updatedLanding)
  const moved = await runPreviewIntegration({ ...base, selectionChangeOnly: true })
  assert.equal(moved.delivered, true)
  assert.match(readFileSync(join(h.staticDir, 'static', 'book', 'chapters', 'a.html'), 'utf8'), /a v2/)
  assert.equal(readFileSync(join(h.staticDir, 'static', 'index.html'), 'utf8'), injectBridge(updatedLanding, '', '', { publication: true }))
  assert.deepEqual(JSON.parse(readFileSync(join(h.staticDir, 'app', 'page-info.json'), 'utf8')), JSON.parse(readFileSync(join(h.staticDir, 'static', 'page-info.json'), 'utf8')))

  // A retained selection change is still observed by a later automatic pass.
  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'v3 after restart', { buildId: 'v3build-1' })
  assert.match(await firstWatcherPass(h, base), /pass: delivered/)
  assert.match(readFileSync(join(h.staticDir, 'static/book/chapters/a.html'), 'utf8'), /v3 after restart/)
  const servedShell = () => readFileSync(join(h.staticDir, 'app.html'), 'utf8')
  assert.match(servedShell(), /window\.__TLDA_CONFIG__=/)
  // A deployed client: a new revision with a new build replaces the served
  // client instead of preserving it, and records the identity it handled.
  const newClient = join(h.root, 'dist-new')
  mkdirSync(join(newClient, 'assets'), { recursive: true })
  writeFileSync(join(newClient, 'index.html'), '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-NEWCLIENT.js"></script></head><body><div id="root"></div></body></html>')
  writeFileSync(join(newClient, 'assets', 'index-NEWCLIENT.js'), 'export {}\n')
  const servedManifest = JSON.parse(readFileSync(join(h.staticDir, 'manifest.json'), 'utf8'))
  for (const entry of Object.values(servedManifest.documents)) entry.classroomCourseId = 'course-control'
  writeFileSync(join(h.staticDir, 'manifest.json'), JSON.stringify(servedManifest))
  const redeployed = await runPreviewIntegration({ ...base, selectionChangeOnly: true, distDir: newClient,
    appIdentity: { ...deployed, revision: 'b'.repeat(40) } })
  assert.equal(redeployed.delivered, true, JSON.stringify(redeployed))
  assert.match(servedShell(), /index-NEWCLIENT\.js/, 'a deployed client replaces the served one')
  const stampedPages = JSON.parse(readFileSync(join(h.staticDir, 'page-info.json'), 'utf8'))
    .map(page => readFileSync(join(h.staticDir, page.file), 'utf8'))
  assert.ok(stampedPages.length && stampedPages.every(html => html.includes('data-tlda-app-link-access') && html.includes('course=course-control')),
    'every carried page has the current App control for the declared course')
  // Preview is its own home-screen app, named apart from testing's "tlda", from any page.
  assert.ok(stampedPages.every(html => (html.match(/<!--tlda-home-screen-->/g) || []).length === 1 && html.includes('content="tlda preview"')),
    'every carried page names Preview as a home-screen app, once')
  assert.match(servedShell(), /<!--tlda-home-screen-->[^]*apple-mobile-web-app-title" content="tlda preview"/)
  const homeScreen = JSON.parse(readFileSync(join(h.staticDir, 'manifest.webmanifest'), 'utf8'))
  assert.deepEqual([homeScreen.name, homeScreen.start_url, homeScreen.scope, homeScreen.display], ['tlda preview', './static/', './', 'standalone'])
  const redeployedState = readFileSync(base.statePath, 'utf8')
  assert.notEqual(JSON.parse(redeployedState).handledAppFingerprint, JSON.parse(establishedState).handledAppFingerprint)
  // A changed destination configuration replaces the served configuration.
  const newConfig = join(h.root, 'config-new')
  mkdirSync(newConfig)
  for (const file of ['daemon.yaml', 'server.yaml']) writeFileSync(join(newConfig, file), readFileSync(join(CONFIG, file), 'utf8'))
  writeFileSync(join(newConfig, 'daemon.yaml'), readFileSync(join(CONFIG, 'daemon.yaml'), 'utf8').replace(/licenseKey: .*/, 'licenseKey: changed-license-control'))
  const reconfigured = await runPreviewIntegration({ ...base, selectionChangeOnly: true, distDir: newClient, configDir: newConfig,
    appIdentity: { revision: 'b'.repeat(40), configuration: [['daemon.yaml', 'c'.repeat(64)]] } })
  assert.equal(reconfigured.delivered, true, JSON.stringify(reconfigured))
  assert.match(servedShell(), /changed-license-control/, 'a changed configuration replaces the served one')
  assert.match(servedShell(), /index-NEWCLIENT\.js/)
  const restartedAgain = await runPreviewIntegration({ ...base, selectionChangeOnly: true, distDir: '/absent-dist-control',
    appIdentity: { revision: 'b'.repeat(40), configuration: [['daemon.yaml', 'c'.repeat(64)]] } })
  assert.equal(restartedAgain.reason, 'inputs unchanged', 'a restart after the deploy skips again')
  // The real watcher identifies the app by its checkout and configuration:
  // its first pass handles that identity, and a restart of it then skips.
  assert.doesNotMatch(await firstWatcherPass(h, base), /inputs unchanged/)
  const watcherState = readFileSync(base.statePath, 'utf8')
  assert.match(await firstWatcherPass(h, base), /inputs unchanged/)
  assert.equal(readFileSync(base.statePath, 'utf8'), watcherState)
})

// The watcher's receiver path delivers a complete tree: the receiver removes
// every file the copy omits. A selection that stops naming an issued page must
// still not withdraw it, so the served static half is carried into the next
// publication, as the prepared installer already does.
test('a selection change through the watcher keeps issued reference pages, their records and app entries', async t => {
  assert.ok(existsSync(join(DIST, 'index.html')), 'run the client build before this integration test')
  const h = await harness()
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir: h.staticDir, secret: 'shhh', isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = {
    courseDir: h.courseDir, projectsDir: h.projectsDir, storeRoot: h.storeRoot,
    staticDir: h.staticDir, distDir: DIST, configDir: CONFIG,
    receiverUrl: `http://127.0.0.1:${server.address().port}/api/preview-copy`, secret: 'shhh',
    statePath: join(h.root, 'state.json'), log() {},
  }
  const reference = 'book/homework/hw-solutions.html'
  const issued = await runPreviewIntegration(base)
  assert.equal(issued.delivered, true)
  const read = path => readFileSync(join(h.staticDir, path), 'utf8')
  const pages = () => JSON.parse(read('static/page-info.json'))
  const issuedReference = read(`static/${reference}`)
  const issuedEntry = read(`app/${reference}`)
  const issuedRecord = pages().find(page => page.file === reference)
  assert.ok(issuedRecord, 'the first publication issues the reference page')
  const issuedFiles = readdirSync(join(h.staticDir, 'static'), { recursive: true }).sort()
  const issuedShell = readFileSync(join(h.staticDir, 'app.html'), 'utf8')

  // The installed publication declares pages at the release root only.
  assert.ok(existsSync(join(h.staticDir, 'page-info.json')))
  rmSync(join(h.staticDir, 'static', 'page-info.json'))

  // The selection changes: the solutions are no longer selected, and a chapter moves.
  const specPath = join(h.courseDir, 'bin', 'book-spec.json')
  const spec = JSON.parse(readFileSync(specPath, 'utf8'))
  spec.outputs = spec.outputs.filter(output => output.variant !== 'solutions')
  writeFileSync(specPath, JSON.stringify(spec))
  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'v2', { buildId: 'v2build-1' })
  assert.match(await firstWatcherPass(h, base), /pass: delivered/)

  assert.match(read('static/book/chapters/a.html'), /a v2/, 'the selected chapter still moves')
  assert.equal(read('app.html'), issuedShell, 'content refresh preserves the installed client and destination configuration')
  assert.equal(read(`static/${reference}`), issuedReference, 'issued reference bytes persist')
  assert.deepEqual(pages().find(page => page.file === reference), issuedRecord, 'its page record persists')
  assert.equal(read(`app/${reference}`), issuedEntry, 'its app shell entry persists')
  assert.deepEqual(JSON.parse(read('app/page-info.json')), pages())
  assert.ok(JSON.parse(read('document-manifest.json')).pages.some(page => page.file === `static/${reference}`))
  assert.deepEqual(readdirSync(join(h.staticDir, 'static'), { recursive: true }).sort(), issuedFiles,
    'nothing withdrawn and nothing added beyond the selection')
})

test('unknown baseline and failed producers preserve exact state and leave inputs pending', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const statePath = join(h.root, 'state.json')
  const base = { ...h, statePath, log: () => {} }
  let installs = 0
  const publishPrepared = async () => { installs++; return { delivered: true, root: 'a'.repeat(64) } }
  for (const previous of ['null', '{"rootSha256":"legacy","deliveredAt":"original"}', '{broken']) {
    writeFileSync(statePath, previous)
    const result = await runPreviewIntegration({ ...base, publishPrepared, selectionChangeOnly: true })
    assert.equal(result.pending, true)
    assert.match(result.reason, /baseline unknown/)
    assert.equal(readFileSync(statePath, 'utf8'), previous)
    assert.equal(installs, 0)
  }
  const explicit = await runPreviewIntegration({ ...base, publishPrepared })
  assert.equal(explicit.delivered, true)
  const handled = readFileSync(statePath, 'utf8')
  const oldFingerprint = JSON.parse(handled).handledInputFingerprint
  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'pending change', { buildId: 'pending-build' })
  await assert.rejects(runPreviewIntegration({ ...base, selectionChangeOnly: true,
    publishPrepared: async () => { throw new Error('delivery failed') } }), /delivery failed/)
  assert.equal(readFileSync(statePath, 'utf8'), handled)
  const refused = await runPreviewIntegration({ ...base, selectionChangeOnly: true,
    publishPrepared: async () => ({ delivered: false, reason: 'installer refused' }) })
  assert.equal(refused.pending, true)
  assert.equal(readFileSync(statePath, 'utf8'), handled)
  await assert.rejects(runPreviewIntegration({ ...base, publishPrepared: async () => ({ delivered: true }) }), /no verified publication root/)
  assert.equal(readFileSync(statePath, 'utf8'), handled)
  const retried = await runPreviewIntegration({ ...base, selectionChangeOnly: true, publishPrepared })
  assert.equal(retried.delivered, true)
  assert.notEqual(JSON.parse(readFileSync(statePath)).handledInputFingerprint, oldFingerprint)
})

test('concurrent watcher and explicit producer commit only their own pinned input/result under the shared lock', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const statePath = join(h.root, 'state.json')
  const base = { ...h, statePath, log: () => {} }
  await runPreviewIntegration({ ...base, publishPrepared: async () => ({ delivered: true, root: '0'.repeat(64) }) })
  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'first input', { buildId: 'concurrent-first' })
  let enterFirst, releaseFirst, enterSecond, releaseSecond
  const firstEntered = new Promise(resolve => { enterFirst = resolve })
  const firstRelease = new Promise(resolve => { releaseFirst = resolve })
  const secondEntered = new Promise(resolve => { enterSecond = resolve })
  const secondRelease = new Promise(resolve => { releaseSecond = resolve })
  let firstInput, secondInput
  const first = runPreviewIntegration({ ...base, selectionChangeOnly: true, publishPrepared: async prepared => {
    firstInput = prepared
    enterFirst()
    await firstRelease
    return { delivered: true, root: '1'.repeat(64) }
  } })
  await firstEntered
  await retainPage(h.storeRoot, 'a', 'chapters/a.qmd', 'second input', { buildId: 'concurrent-second' })
  const second = runPreviewIntegration({ ...base, publishPrepared: async prepared => {
    secondInput = prepared
    enterSecond()
    await secondRelease
    return { delivered: true, root: '2'.repeat(64) }
  } })
  releaseFirst()
  await first
  await secondEntered
  const interim = JSON.parse(readFileSync(statePath))
  assert.equal(firstInput.items.find(item => item.project === 'a').buildId, 'concurrent-first')
  assert.equal(interim.rootSha256, '1'.repeat(64))
  assert.equal(interim.handledInputFingerprint, firstInput.inputFingerprint)
  assert.equal(secondInput.items.find(item => item.project === 'a').buildId, 'concurrent-second')
  releaseSecond()
  await second
  const final = JSON.parse(readFileSync(statePath))
  assert.equal(final.rootSha256, '2'.repeat(64))
  assert.equal(final.handledInputFingerprint, secondInput.inputFingerprint)
  assert.notEqual(final.handledInputFingerprint, interim.handledInputFingerprint)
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

test('child-process HTML pass produces identical page-info.json, toc.json, bridged HTML, missing-link logs, and walkthrough refusal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-html-worker-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const linked = join(root, 'linked')
  const courseDir = join(root, 'course')
  const out = join(root, 'static')
  mkdirSync(courseDir, { recursive: true })
  fixtureCourse(courseDir)

  const chapterRaw = '<html><head><title>Alpha</title></head><body><h1 id="alpha">Alpha Heading</h1><section id="sec-1"><h2>Sub 1</h2></section></body></html>'
  const slidesRaw = '<html><head><title>Deck</title></head><body><div class="reveal"><div class="slides"><section id="slide-1"><h1>Deck Heading</h1></section></div></div></body></html>'
  mkdirSync(join(linked, 'chapters'), { recursive: true })
  mkdirSync(join(linked, 'decks'), { recursive: true })
  writeFileSync(join(linked, 'index.html'), LANDING)
  writeFileSync(join(linked, 'chapters', 'a.html'), chapterRaw)
  writeFileSync(join(linked, 'decks', 'd.html'), slidesRaw)
  writeFileSync(join(linked, 'page-info.json'), JSON.stringify([
    { file: 'index.html', width: 1041, height: 1000, title: 'Old Index', build: { buildId: 'idx-1' } },
    { file: 'chapters/a.html', width: 1041, height: 1000, title: '', source: { file: 'chapters/a.qmd' }, build: { buildId: 'a-1' } },
    { file: 'decks/d.html', width: 1041, height: 1000, title: '', variant: 'slides', source: { file: 'decks/d.qmd' }, build: { buildId: 'd-1' } },
  ]))

  const logs = []
  const result = await assembleStaticHalf({
    linkedBookDir: linked,
    courseDir,
    assets: ['homework/handouts/sample-handout.zip', 'homework/handouts/missing-handout.zip'],
    staticDir: out,
    log: line => logs.push(line),
  })

  // Verify child-process execution happens in a distinct OS process
  const workerRun = await instrumentStaticHalfOffLoop({
    staticDir: out,
    selectedPages: [],
    pages: result.pages,
  })
  assert.equal(typeof workerRun.workerPid, 'number')
  assert.notEqual(workerRun.workerPid, process.pid, 'HTML pass runs in a child OS process, not unified-server')

  // Verify bridged HTML for landing, chapter, and slides
  assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), injectBridge(LANDING, '', '', { publication: true }))
  assert.equal(readFileSync(join(out, 'book', 'chapters', 'a.html'), 'utf8'), injectBridge(chapterRaw, '', '', { publication: true }))
  assert.equal(readFileSync(join(out, 'book', 'decks', 'd.html'), 'utf8'), injectSlidesBridge(slidesRaw, { publication: true }))

  // Verify page-info.json and toc.json written by worker match returned structures
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'page-info.json'), 'utf8')), JSON.parse(JSON.stringify(result.pages)))
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'toc.json'), 'utf8')), result.toc)
  assert.ok(result.toc.some(row => row.title === 'Alpha Heading' && row.page === 2))
  assert.ok(result.toc.some(row => row.title === 'Sub 1' && row.anchor === 'sec-1' && row.page === 2))

  // Verify missing-link logs
  assert.deepEqual(result.missingLinks.sort(), [
    'book/chapters/not-ready.html',
    'book/homework/handouts/missing-handout.zip',
  ])
  assert.ok(logs.includes('[preview-integration] landing link not carried: book/chapters/not-ready.html'))
  assert.ok(logs.includes('[preview-integration] landing link not carried: book/homework/handouts/missing-handout.zip'))

  // Verify walkthrough refusal propagates exact assertNoWalkthrough error message from child process
  writeFileSync(
    join(linked, 'decks', 'd.html'),
    `${slidesRaw}\n<!-- working-spec\nprivate instructor notes\n-->`,
  )
  const outWalkthrough = join(root, 'static-walkthrough')
  await assert.rejects(
    assembleStaticHalf({ linkedBookDir: linked, courseDir, staticDir: outWalkthrough, log: () => {} }),
    /Rendered output contains a private slide walkthrough; refusing retention\/publication/,
  )
})

test('post-publish hook ignores non-members and a disabled switch', async () => {
  const h = await harness()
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
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const previous = { ...process.env }
  try {
    process.env.TLDA_PREVIEW_INTEGRATION = '1'
    process.env.TLDA_PREVIEW_ARTIFACT_STORE = h.storeRoot
    process.env.TLDA_STATIC_DIR = h.staticDir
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
    const statePath = `${h.staticDir}.integration-state.json`
    assert.equal(existsSync(statePath), false, 'a preparation-only callback cannot establish the baseline')
    let memberInput
    const published = await refreshPreviewFromIntegration('b', { ...options, publishPrepared: async prepared => {
      memberInput = prepared
      return { delivered: true, root: 'c'.repeat(64), files: 1, members: prepared.items.length }
    } })
    assert.equal(published.delivered, true)
    const memberState = readFileSync(statePath, 'utf8')
    assert.equal(JSON.parse(memberState).handledInputFingerprint, memberInput.inputFingerprint)
    const watcher = await runPreviewIntegration({ ...h, statePath, spec, selectionChangeOnly: true,
      publishPrepared: async () => { throw new Error('unchanged member inputs must not install twice') } })
    assert.equal(watcher.reason, 'inputs unchanged')
    assert.equal(readFileSync(statePath, 'utf8'), memberState)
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

test('a missing linked input blocks with a named, recorded refusal and later settles', async t => {
  const h = await harness()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir: h.staticDir, secret: 'shhh', isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/api/preview-copy`
  const base = {
    courseDir: h.courseDir, projectsDir: h.projectsDir, storeRoot: h.storeRoot,
    staticDir: h.staticDir, distDir: DIST, configDir: CONFIG,
    receiverUrl: url, secret: 'shhh', statePath: join(h.root, 'state.json'),
    log: () => {},
  }
  // The course generator refuses the rolling selection while a linked asset
  // is absent, exactly as the iMac watcher loop hits it.
  const generatorPath = join(h.courseDir, 'bin', 'generate-index.py')
  const goodGenerator = readFileSync(generatorPath, 'utf8')
  writeFileSync(generatorPath, 'import sys\nsys.stderr.write("refusing rolling selection: linked asset is absent: exams/handouts/midterm-1.pdf\\n")\nsys.exit(1)\n')
  const blocked = await runPreviewIntegration(base)
  assert.equal(blocked.delivered, false, 'a refused selection must not deliver')
  assert.equal(blocked.pending, true, 'a refused selection stays pending, not settled')
  assert.equal(blocked.blockedOn, 'exams/handouts/midterm-1.pdf')
  const blockedState = JSON.parse(readFileSync(base.statePath, 'utf8'))
  assert.equal(blockedState.blockedOn, 'exams/handouts/midterm-1.pdf', 'the missing input is recorded in integration state')
  assert.match(blockedState.blockedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, 'the refusal carries a timestamp')
  assert.equal(existsSync(join(h.staticDir, 'index.html')), false, 'the served tree is left alone while blocked')

  // With the input restored, the next pass settles and clears the block.
  writeFileSync(generatorPath, goodGenerator)
  const settled = await runPreviewIntegration(base)
  assert.equal(settled.delivered, true, 'restoring the input settles the preview')
  const settledState = JSON.parse(readFileSync(base.statePath, 'utf8'))
  assert.equal(settledState.blockedOn, undefined, 'settlement clears the recorded block')
  assert.match(settledState.rootSha256, /^[a-f0-9]{64}$/)
})
