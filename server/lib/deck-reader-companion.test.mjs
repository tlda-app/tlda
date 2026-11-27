import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { buildQuartoProject } from './build-quarto-project.mjs'
import { retainedArtifact } from './build-artifacts.mjs'
import { companionViewFormat, readReaderCompanion } from './reader-companion.mjs'

const fixtureOptions = { skip: ['/Applications/quarto/bin/quarto', '/usr/local/bin/quarto', '/opt/homebrew/bin/quarto']
  .some(existsSync) ? 'fixed-location Quarto takes precedence over the PATH fixture; run this command fixture in Linux CI' : false }

// Real compiler invocation, staging, retention and linking; only the external
// Quarto executable is a fixture. This does not claim Quarto/browser acceptance.
const QUARTO = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), root = args[1], reader = args.includes('reader');
const source = fs.readFileSync(root, 'utf8');
const version = source.match(/VERSION_[A-Z]+/)[0];
fs.appendFileSync(process.env.TLDA_READER_TEST_LOG, JSON.stringify({args, version, root, cwd:process.cwd(), primaryOutputSeen:fs.existsSync('primary-only.html')})+'\\n');
if (!reader) fs.writeFileSync('primary-only.html', 'primary transient output');
if (reader && source.includes('FAIL_READER')) { console.error('reader fixture failed'); process.exit(3); }
const base = reader ? '_reader' : '.', file = path.join(base, root.replace(/\\.qmd$/, '.html'));
const support = path.join(path.dirname(file), 'deck_files');
fs.mkdirSync(path.join(support, 'widget'), {recursive:true});
fs.mkdirSync(path.join(base, 'site_libs'), {recursive:true});
fs.writeFileSync(path.join(base, 'site_libs/runtime.js'), '/* '+(reader?'reader':'deck')+' '+version+' */');
fs.writeFileSync(path.join(support, 'plot.svg'), '<svg>'+version+'</svg>');
fs.writeFileSync(path.join(support, 'widget/index.html'), '<script src="widget.js"></script><link href="widget.css" rel="stylesheet">');
fs.writeFileSync(path.join(support, 'widget/widget.js'), '/* '+version+' */');
fs.writeFileSync(path.join(support, 'widget/widget.css'), '/* '+version+' */');
if (reader && source.includes('MISSING_FIGURE')) fs.unlinkSync(path.join(support, 'plot.svg'));
const asReader = reader ? !source.includes('READER_AS_SLIDES') : source.includes('PLAIN_PRIMARY');
const body = asReader ? '<main><h1>Reader '+version+'</h1></main>' : '<div class="reveal"><div class="slides"><section class="slide"><h1>'+version+'</h1></section></div></div><script>Reveal.initialize({width:1008,height:720})</script>';
fs.writeFileSync(file, '<html><head><script src="../site_libs/runtime.js"></script></head><body>'+body+'<img src="deck_files/plot.svg"><iframe src="deck_files/widget/index.html"></iframe></body></html>');
console.error('Output created: '+path.relative(path.dirname(root), file));
`

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'reader-pilot-test-'))
  const repo = join(base, 'repo'), bin = join(base, 'bin'), outputDir = join(base, 'out'), storeRoot = join(base, 'store')
  mkdirSync(join(repo, 'decks'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(bin, 'quarto'), QUARTO, { mode: 0o755 })
  const priorPath = process.env.PATH, priorLog = process.env.TLDA_READER_TEST_LOG
  process.env.PATH = `${bin}:${priorPath}`
  process.env.TLDA_READER_TEST_LOG = join(base, 'commands.jsonl')
  t.after(() => {
    process.env.PATH = priorPath
    if (priorLog === undefined) delete process.env.TLDA_READER_TEST_LOG
    else process.env.TLDA_READER_TEST_LOG = priorLog
    rmSync(base, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.test')
  writeFileSync(join(repo, '_quarto.yml'), 'project:\n  type: default\n')
  writeFileSync(join(repo, '_quarto-reader.yml'), 'project:\n  type: default\n  output-dir: _reader\nformat: live-html\n')
  writeFileSync(join(repo, '_quarto-slides.yml'), 'project:\n  render: [decks/deck.qmd]\n')
  const root = 'decks/deck.qmd', name = 'fixture-deck'
  function commit(version, opt = true, extra = '') {
    writeFileSync(join(repo, root), `---\ntitle: Fixture\n${opt === null ? '' : `tlda:\n  reader: ${opt}\n`}---\n\n# ${version}\n\n${extra}\n`)
    git('add', '-A'); git('commit', '-m', version)
    return git('rev-parse', 'HEAD')
  }
  async function build(sourceRevision, options = {}) {
    // Materialize the exact Git revision, not the possibly newer working copy.
    const projectDir = mkdtempSync(join(base, 'build-'))
    const archive = join(base, 'source.tar')
    git('archive', '--format=tar', `--output=${archive}`, sourceRevision)
    execFileSync('tar', ['-xf', archive, '-C', projectDir])
    try {
      return await buildQuartoProject(name, options.log || (() => {}), { projectDir, outputDir, storeRoot,
        sourceRevision, ordinaryRoots: [root], project: { name, mainFile: root, format: 'qmd' }, ...options })
    } finally { rmSync(projectDir, { recursive: true, force: true }) }
  }
  return { base, repo, outputDir, storeRoot, root, name, commit, build, git,
    commands: () => readFileSync(join(base, 'commands.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) }
}

// A root that fails is reported, not thrown: buildQuartoProject keeps
// rendering its siblings and answers ok:false, naming each failed root and
// its error (build-quarto-project.mjs, "continuing with sibling roots").
async function refused(building, pattern, root = 'decks/deck.qmd') {
  const result = await building
  assert.equal(result.ok, false, `the build was not refused: ${JSON.stringify({ ok: result.ok, error: result.error ?? null })}`)
  assert.deepEqual(result.rootFailures.map(failure => failure.root), [root])
  assert.match(result.rootFailures[0].error, pattern)
  assert.match(result.error, pattern)
  return result
}

function checkDependencies(outputDir, page) {
  const html = readFileSync(join(outputDir, page), 'utf8')
  for (const [, reference] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const path = resolve(outputDir, dirname(page), reference)
    assert.ok(path.startsWith(`${outputDir}/`), reference)
    assert.ok(existsSync(path), `missing ${page} -> ${reference}`)
    if (reference.endsWith('.html')) checkDependencies(outputDir, relative(outputDir, path))
  }
}

test('one immutable source produces a native deck and an isolated, identified live reader; edits refresh both', fixtureOptions, async t => {
  const f = fixture(t)
  const first = f.commit('VERSION_ONE')
  const newer = f.commit('VERSION_TWO')
  const result = await f.build(first)
  assert.equal(result.manifest.view.kind, 'slides')
  assert.equal(result.manifest.pages.length, 1)
  assert.equal(result.manifest.pages[0].slides.length, 1)
  assert.equal(result.manifest.pages[0].width, 1008)
  assert.equal(result.manifest.pages[0].build.sourceRevision, first)
  assert.deepEqual(result.manifest.assets, ['reader-companion.json'])
  const before = readReaderCompanion(f.outputDir)
  assert.equal(before.sourceRevision, first)
  assert.equal(before.buildId, result.manifest.pages[0].build.buildId)
  assert.equal(before.root, f.root)
  assert.equal(before.href, `/docs/${f.name}/${before.file}`)
  assert.match(readFileSync(join(f.outputDir, before.file), 'utf8'), /VERSION_ONE/)
  assert.deepEqual(f.commands().map(c => c.version), ['VERSION_ONE', 'VERSION_ONE'])
  assert.deepEqual(f.commands()[1].args, ['render', f.root, '--profile', 'reader', '--to', 'live-html'])
  assert.notEqual(f.commands()[0].cwd, f.commands()[1].cwd)
  assert.equal(f.commands()[1].primaryOutputSeen, false, 'reader snapshot precedes primary-render side effects')
  assert.match(readFileSync(join(f.repo, f.root), 'utf8'), /VERSION_TWO/)
  for (const page of [result.manifest.pages[0].file, before.file]) checkDependencies(f.outputDir, page)
  // Both formats deliberately emit the same asset names with different bytes.
  for (const [page, label] of [[result.manifest.pages[0].file, 'deck'], [before.file, 'reader']]) {
    const html = readFileSync(join(f.outputDir, page), 'utf8')
    const runtime = html.match(/src="([^"]+runtime.js)"/)[1]
    assert.match(readFileSync(resolve(f.outputDir, dirname(page), runtime), 'utf8'), new RegExp(label + ' VERSION_ONE'))
  }
  assert.equal(await companionViewFormat(f.outputDir, before.file, 'slides'), 'html')
  assert.equal(await companionViewFormat(f.outputDir, result.manifest.pages[0].file, 'slides'), 'slides')
  assert.equal(await companionViewFormat(f.outputDir, before.file.replace('.html', '-other.html'), 'slides'), 'slides')

  const next = await f.build(newer, { changedFiles: [f.root] })
  const after = readReaderCompanion(f.outputDir)
  assert.equal(after.sourceRevision, newer)
  assert.equal(after.buildId, next.manifest.pages[0].build.buildId)
  assert.notEqual(after.file, before.file)
  assert.equal(existsSync(join(f.outputDir, before.file)), false)
  for (const page of [next.manifest.pages[0].file, after.file]) {
    assert.match(readFileSync(join(f.outputDir, page), 'utf8'), /VERSION_TWO/)
    checkDependencies(f.outputDir, page)
  }
  const commandsBefore = f.commands().length
  await f.build(newer, { liveRootsToCompile: [] })
  assert.equal(f.commands().length, commandsBefore, 'retained pair relinks without rendering')
  assert.deepEqual(readReaderCompanion(f.outputDir), after)
})

test('opt-in isolation and removal leave ordinary decks single-rendered', fixtureOptions, async t => {
  const f = fixture(t)
  const plain = await f.build(f.commit('VERSION_PLAIN', null))
  assert.equal(f.commands().length, 1)
  assert.equal(plain.manifest.view.kind, 'slides')
  assert.equal(readReaderCompanion(f.outputDir), null)
  await f.build(f.commit('VERSION_ON'))
  assert.ok(readReaderCompanion(f.outputDir))
  await f.build(f.commit('VERSION_OFF', false), { changedFiles: [f.root] })
  assert.equal(readReaderCompanion(f.outputDir), null)
  assert.equal(f.commands().length, 4)
})

test('control: refused() fails a build that succeeds, and one refused for another reason', fixtureOptions, async t => {
  const f = fixture(t)
  await assert.rejects(refused(f.build(f.commit('VERSION_GOOD')), /reader fixture failed/), /the build was not refused/)
  await assert.rejects(refused(f.build(f.commit('VERSION_BAD', true, 'FAIL_READER')), /reader input link escapes build source/))
})

test('reader failure refuses the new artifact and preserves the old pair with its old provenance', fixtureOptions, async t => {
  const f = fixture(t)
  const good = f.commit('VERSION_GOOD')
  const result = await f.build(good)
  const previous = readReaderCompanion(f.outputDir)
  const oldDeck = readFileSync(join(f.outputDir, result.manifest.pages[0].file), 'utf8')
  const bad = f.commit('VERSION_BAD', true, 'FAIL_READER')
  await refused(f.build(bad), /reader fixture failed/)
  assert.deepEqual(readReaderCompanion(f.outputDir), previous)
  assert.equal(readFileSync(join(f.outputDir, result.manifest.pages[0].file), 'utf8'), oldDeck)
  assert.equal(retainedArtifact(f.name, f.root, 'main', { storeRoot: f.storeRoot }).provenance.sourceRevision, good)
})

test('opt-in refuses multiple declared roots before rendering', fixtureOptions, async t => {
  const f = fixture(t)
  const revision = f.commit('VERSION_ONE')
  await assert.rejects(f.build(revision, { ordinaryRoots: [f.root, f.root] }), /exactly one declared deck root/)
  assert.equal(existsSync(join(f.base, 'commands.jsonl')), false)
})

test('an unrelated dangling link does not stop the deck or its reader; it is named once in the log', fixtureOptions, async t => {
  const f = fixture(t)
  // The course case: a link to a stylesheet that is gone, which the deck never uses.
  mkdirSync(join(f.repo, 'exams'), { recursive: true })
  symlinkSync('../homework/homework.css', join(f.repo, 'exams/homework.css'))
  const revision = f.commit('VERSION_DANGLING')
  const lines = []
  const result = await f.build(revision, { log: line => lines.push(String(line)) })
  assert.equal(result.ok, true, result.error)
  const companion = readReaderCompanion(f.outputDir)
  assert.equal(companion.sourceRevision, revision)
  assert.equal(companion.buildId, result.manifest.pages[0].build.buildId, 'the deck and its reader are one build')
  assert.match(readFileSync(join(f.outputDir, companion.file), 'utf8'), /VERSION_DANGLING/)
  assert.deepEqual(lines.filter(line => line.includes('does not exist')),
    ['[qmd] decks/deck.qmd: WARN: reader input link target does not exist: exams/homework.css -> homework/homework.css; not copied for the reader render'])
})

test('escaping source link fails before rendering and preserves the previous pair', fixtureOptions, async t => {
  const f = fixture(t)
  const good = f.commit('VERSION_GOOD')
  await f.build(good)
  const previous = readReaderCompanion(f.outputDir)
  const calls = f.commands().length
  writeFileSync(join(f.base, 'private-sentinel'), 'disposable fixture only')
  symlinkSync(join(f.base, 'private-sentinel'), join(f.repo, 'external-link'))
  const bad = f.commit('VERSION_BAD')
  await refused(f.build(bad), /reader input link escapes build source/)
  assert.equal(f.commands().length, calls, 'neither renderer ran after containment refusal')
  assert.deepEqual(readReaderCompanion(f.outputDir), previous)
  assert.equal(retainedArtifact(f.name, f.root, 'main', { storeRoot: f.storeRoot }).provenance.sourceRevision, good)
})

test('missing profile, missing reader figure, wrong reader format and non-deck primary all refuse', fixtureOptions, async t => {
  for (const [marker, pattern] of [
    ['MISSING_PROFILE', /reader companion failed.*requires the reader profile/],
    ['MISSING_FIGURE', /reader companion failed.*missing own figure/],
    ['READER_AS_SLIDES', /reader companion failed.*instead of a reading page/],
    ['PLAIN_PRIMARY', /requires a rendered native deck/],
  ]) await t.test(marker, async t => {
    const f = fixture(t)
    if (marker === 'MISSING_PROFILE') rmSync(join(f.repo, '_quarto-reader.yml'))
    const revision = f.commit('VERSION_BAD', true, marker)
    await assert.rejects(f.build(revision), pattern)
    assert.equal(retainedArtifact(f.name, f.root, 'main', { storeRoot: f.storeRoot }), null)
    assert.equal(readReaderCompanion(f.outputDir), null)
  })
})
