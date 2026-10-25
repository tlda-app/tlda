#!/usr/bin/env node
/**
 * COMPILED OUTPUT IS A CACHE: delete its bytes and the document comes back.
 *
 * Skip's rule, and the thing that was not true: *"removing their bytes should
 * cause recompilation, not break the document."* `readArtifact` raised when a
 * selected build's `output/` was gone, and that raise reached the predicate the
 * build uses to decide what to compile -- for EVERY declared root, not only the
 * one that lost its bytes. One evicted chapter refused the whole project's next
 * build, and the only repair was restoring the directory by hand.
 *
 * WHY THIS RUNS THE REAL RENDERER over a copy of a real chapter. A unit test of
 * `readArtifact` cannot see any of this: the defect is in what the CALLERS do
 * with its answer, and the proof that a cache miss is recoverable is a page
 * that renders again. `AGENTS.md`: *"a fixture exercises a path no user is on,
 * so every verdict reached on it measures the fixture."* So this builds through
 * `buildQuartoProject` -- the adapter the build worker calls -- against a copy
 * of `chapter-joint-distributions-and-independence`, with its own `_quarto.yml`,
 * its own pre-render hooks and its own shared-code generation.
 *
 * THE CONTROL IS NOT OPTIONAL. The second build here compiles the root for one
 * reason only: its cache is gone. A build that compiles the root anyway -- a
 * change set that happens to touch its closure -- would go green without
 * measuring anything. So the same build runs FIRST with the bytes present, and
 * has to compile nothing. Only then does removing the bytes mean what the
 * assertion says it means.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildQuartoProject } from '../server/lib/build-quarto-project.mjs'
import { ensureHistoricalQuartoPage } from '../server/lib/historical-quarto.mjs'
import { closeProjectStore, initProjectStore } from '../server/lib/project-store.mjs'
import {
  artifactDir,
  listArtifacts,
  readArtifact,
  referenceArtifactOnBranch,
  resolveArtifact,
  retainArtifact,
  rootStoreDir,
} from '../server/lib/build-artifacts.mjs'

// A real project of Skip's, read and never written. The root is one of its
// smaller chapters; the change set names a different chapter of the same
// project, which the control below proves is outside this root's closure.
const REAL_SOURCE = new URL('../server/projects/chapter-joint-distributions-and-independence/source', import.meta.url).pathname
const ROOT = 'chapters/moments-location.qmd'
const PAGE = 'chapters/moments-location.html'
const UNRELATED_CHANGE = 'chapters/moments-population.qmd'
const REVISION_ONE = 'a'.repeat(40)
const REVISION_TWO = 'b'.repeat(40)

// Copying the project twice (once here, once by the renderer's own build tree)
// needs room. Said up front and with both numbers, because the failure without
// it is an ENOSPC from inside Quarto that names a path in a temp directory and
// nothing about why it was asked for.
const SCRATCH_NEEDED_BYTES = 1_400_000_000

function requireScratchSpace(where) {
  const { bsize, bavail } = statfsSync(where)
  const free = bsize * bavail
  if (free >= SCRATCH_NEEDED_BYTES) return free
  throw new Error(
    `this test copies ${REAL_SOURCE} twice and needs about ${Math.round(SCRATCH_NEEDED_BYTES / 1e6)}MB free under ${where};`
    + ` ${Math.round(free / 1e6)}MB is available, measured at ${new Date().toISOString()}.`
    + ' Nothing was built, so this is a statement about the machine and not about the code under test.',
  )
}

/**
 * `server/projects/` is gitignored machine-local data, not repository content,
 * so this chapter is present in the canonical checkout and in no worktree,
 * clone or CI container. Said as a sentence naming the path and the reason,
 * because the bare failure is an `ENOENT` raised from inside `cpSync` that
 * names a path nobody asked for and explains none of this.
 *
 * Depending on it is deliberate, not an oversight: `AGENTS.md` requires a
 * feature touching real content to be tested against real content, and a
 * hand-made chapter would measure the fixture rather than the build.
 */
function requireRealProjectContent() {
  if (existsSync(REAL_SOURCE)) return
  throw new Error(
    `this test builds a copy of ${REAL_SOURCE}, which is not there.`
    + ' That path is under `server/projects/`, which .gitignore excludes, so it exists only in the'
    + ' canonical checkout on a machine that has the project -- never in a worktree, a fresh clone'
    + ' or CI. Nothing was built, so this says where the test is running and nothing about the code.',
  )
}

function copiedProject() {
  requireRealProjectContent()
  requireScratchSpace(tmpdir())
  const base = mkdtempSync(join(tmpdir(), 'cache-miss-'))
  const projectDir = join(base, 'source')
  cpSync(REAL_SOURCE, projectDir, { recursive: true, verbatimSymlinks: true })
  // The checked-in render output is not an input, and leaving it makes a
  // "built" assertion ambiguous about which build wrote the page.
  rmSync(join(projectDir, '_book'), { recursive: true, force: true })
  return { base, projectDir, outputDir: join(base, 'output'), storeRoot: join(base, 'store') }
}

const quiet = () => {}

const build = ({ projectDir, outputDir, storeRoot }, { changedFiles, sourceRevision }) => buildQuartoProject(
  'cache-miss-book',
  quiet,
  {
    projectDir,
    outputDir,
    storeRoot,
    project: { name: 'cache-miss-book', format: 'qmd', documentRoots: [ROOT] },
    ordinaryRoots: [ROOT],
    declaredRoots: [ROOT],
    changedFiles,
    branch: 'main',
    sourceRevision,
  },
)

test('a root whose compiled bytes are gone is recompiled, and its page comes back', async (t) => {
  const tree = copiedProject()
  t.after(() => rmSync(tree.base, { recursive: true, force: true }))

  const first = await build(tree, { changedFiles: [ROOT], sourceRevision: REVISION_ONE })
  assert.equal(first.ok, true, 'the first build renders the chapter')
  assert.deepEqual(first.compiled.map(entry => entry.root), [ROOT])
  const firstBuildId = first.compiled[0].buildId
  const servedPage = join(tree.outputDir, PAGE)
  assert.ok(statSync(servedPage).size > 0, 'and links a page for it')
  const firstBytes = readFileSync(servedPage, 'utf8')

  // THE CONTROL. Same change set as the repair build below, bytes still in
  // place: nothing may compile. If this compiles the root, the change set
  // reaches its closure and the repair build proves nothing.
  const control = await build(tree, { changedFiles: [UNRELATED_CHANGE], sourceRevision: REVISION_TWO })
  assert.deepEqual(control.compiled, [], `${UNRELATED_CHANGE} must be outside ${ROOT}'s closure for this test to measure anything`)
  assert.equal(readArtifact('cache-miss-book', ROOT, 'main', { storeRoot: tree.storeRoot }).buildId, firstBuildId,
    'and the retained build is reused rather than replaced')

  // Remove ONLY the compiled bytes. Provenance and the selection stay, and so
  // does every revision of the source.
  const output = join(artifactDir('cache-miss-book', ROOT, 'main', firstBuildId, tree.storeRoot), 'output')
  rmSync(output, { recursive: true, force: true })
  assert.ok(existsSync(join(dirname(output), 'provenance.json')), 'the artifact keeps its provenance')

  const miss = resolveArtifact('cache-miss-book', ROOT, 'main', { storeRoot: tree.storeRoot })
  assert.equal(miss.miss, true, 'the store reports a cache miss rather than raising')
  assert.equal(miss.cause, 'output-missing')
  assert.equal(miss.sourceRevision, REVISION_ONE, 'and still names the revision the lost build came from')
  assert.equal(miss.root, ROOT, 'by its real path, not its on-disk slug')

  // The same build that compiled nothing a moment ago.
  const repair = await build(tree, { changedFiles: [UNRELATED_CHANGE], sourceRevision: REVISION_TWO })
  assert.equal(repair.ok, true)
  assert.deepEqual(repair.compiled.map(entry => entry.root), [ROOT], 'the root with no compiled bytes is recompiled')
  assert.notEqual(repair.compiled[0].buildId, firstBuildId,
    'as a NEW build with its own identity -- a recompile is not the build whose bytes were lost')
  assert.deepEqual(repair.unbuilt, [], 'and nothing is left unbuilt')

  const rebuilt = readArtifact('cache-miss-book', ROOT, 'main', { storeRoot: tree.storeRoot })
  assert.equal(rebuilt.buildId, repair.compiled[0].buildId, 'the new build is what the root now selects')
  assert.equal(rebuilt.provenance.sourceRevision, REVISION_TWO, 'built from the revision that asked for it')
  assert.ok(statSync(join(rebuilt.output, PAGE)).size > 0, 'with bytes in the store again')

  // THE DISPLAY SURFACE: the linked tree the publication replaces, which is
  // what the reader is eventually served. Asserted on measured properties of
  // the page rather than on a guess about its content -- this chapter is R
  // setup and carries no heading of its own, and an assertion about markup it
  // never had would pass or fail for reasons unrelated to the cache.
  const rebuiltBytes = readFileSync(servedPage, 'utf8')
  assert.ok(rebuiltBytes.startsWith('<!DOCTYPE html'), 'the served page is a complete document again')
  assert.ok(rebuiltBytes.trimEnd().endsWith('</html>'), 'and it is not truncated')
  const drift = Math.abs(rebuiltBytes.length - firstBytes.length) / firstBytes.length
  assert.ok(drift < 0.05, `the rebuilt page is the same page: ${firstBytes.length} bytes before, ${rebuiltBytes.length} after`)
  // The render's companion assets, not only its HTML: a page whose `_files`
  // directory did not come back displays without its figures.
  const assets = join(rebuilt.output, 'chapters', 'moments-location_files')
  assert.ok(existsSync(assets) && readdirSync(assets).length > 0, 'and the page\'s rendered assets came back with it')
})

/**
 * The cheap half: what the store says when bytes go missing in each of the
 * ways they can, without paying for a render to find out. These are the
 * distinctions the repair path reads, so they are asserted on their own.
 */
test('the store tells a cache miss from a corrupt store, and says which kind', async (t) => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'cache-miss-store-'))
  // `retainArtifact` COPIES out of the directory it is given, so the staging
  // tree is the caller's to remove -- nothing downstream owns it. Tracked and
  // removed here because a test that leaks one tree per run is a test that
  // fills the disk slowly enough that nobody connects the two.
  const staged = []
  t.after(() => {
    rmSync(storeRoot, { recursive: true, force: true })
    for (const dir of staged) rmSync(dir, { recursive: true, force: true })
  })
  const project = 'book'
  const render = (text) => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-miss-render-'))
    staged.push(dir)
    writeFileSync(join(dir, 'page.html'), text)
    return dir
  }

  const built = await retainArtifact({
    project, root: ROOT, branch: 'main', storeRoot,
    fromDir: render('compiled'), sourceRevision: REVISION_ONE,
  })

  // 1. Output gone, build directory intact: provenance still answers.
  rmSync(join(artifactDir(project, ROOT, 'main', built.buildId, storeRoot), 'output'), { recursive: true, force: true })
  const outputMissing = resolveArtifact(project, ROOT, 'main', { storeRoot })
  assert.equal(outputMissing.cause, 'output-missing')
  assert.equal(outputMissing.sourceRevision, REVISION_ONE)
  assert.ok(outputMissing.provenance, 'provenance survived and is reported')

  // The linker's view skips it instead of raising, which is what lets every
  // OTHER root still link.
  const seen = []
  assert.deepEqual(listArtifacts(project, 'main', storeRoot, { onMiss: miss => seen.push(miss.cause) }), [])
  assert.deepEqual(seen, ['output-missing'], 'and the miss is reported, not swallowed')

  // 2. The whole build directory gone: the selection still names the revision.
  rmSync(artifactDir(project, ROOT, 'main', built.buildId, storeRoot), { recursive: true, force: true })
  const buildMissing = resolveArtifact(project, ROOT, 'main', { storeRoot })
  assert.equal(buildMissing.cause, 'build-missing')
  assert.equal(buildMissing.sourceRevision, REVISION_ONE, 'recovered from the selection, which records it')
  assert.equal(buildMissing.root, ROOT, 'and the root by its real path, which the selection also records')
  assert.equal(buildMissing.provenance, null, 'with no provenance invented for a directory that is gone')

  // 3. An exact historical build, asked for by id, says it was asked for by id.
  // Recompiling cannot answer this request: a new render is a different build.
  assert.equal(resolveArtifact(project, ROOT, 'main', { storeRoot, buildId: built.buildId }).requestedBuildId, built.buildId)

  // 4. Corrupt metadata is NOT a cache miss and must never be rendered over.
  const other = 'chapters/corrupt.qmd'
  mkdirSync(rootStoreDir(project, other, 'main', storeRoot), { recursive: true })
  writeFileSync(join(rootStoreDir(project, other, 'main', storeRoot), 'selected.json'), '{ not json')
  assert.throws(() => resolveArtifact(project, other, 'main', { storeRoot }), /is not valid JSON/)
})

test('a cross-branch reference to bytes that are gone refuses, and names why', async (t) => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'cache-miss-ref-'))
  const from = mkdtempSync(join(tmpdir(), 'cache-miss-render-'))
  t.after(() => {
    rmSync(storeRoot, { recursive: true, force: true })
    rmSync(from, { recursive: true, force: true })
  })
  const project = 'book'
  writeFileSync(join(from, 'page.html'), 'compiled on the chapter branch')

  const built = await retainArtifact({ project, root: ROOT, branch: 'chapter-x', storeRoot, fromDir: from, sourceRevision: REVISION_ONE })
  await referenceArtifactOnBranch({ project, root: ROOT, fromBranch: 'chapter-x', toBranch: 'main', storeRoot })
  assert.equal(readArtifact(project, ROOT, 'main', { storeRoot }).heldOn, 'chapter-x',
    'main resolves the artifact through the reference while the bytes are there')

  rmSync(join(artifactDir(project, ROOT, 'chapter-x', built.buildId, storeRoot), 'output'), { recursive: true, force: true })

  // The reference still resolves to the holder, and reports the miss there.
  const miss = resolveArtifact(project, ROOT, 'main', { storeRoot })
  assert.equal(miss.miss, true)
  assert.equal(miss.heldOn, 'chapter-x', 'the miss names the branch whose store lost the bytes')
  assert.equal(miss.sourceRevision, REVISION_ONE, 'and the revision to rebuild, so the reference stays repairable')

  // Making a transfer of bytes that are gone is still refused: a selection
  // pointing at nothing would surface as a 404 at link time, far from here.
  await assert.rejects(
    () => referenceArtifactOnBranch({ project, root: ROOT, fromBranch: 'chapter-x', toBranch: 'other', storeRoot }),
    /cannot make chapter-x's build available to other.*has no compiled output \(output-missing/s,
  )
})

/**
 * THE OTHER HALF OF THE RULE, and the half Skip separated out: a NEW change
 * builds as the main document and must be a descendant of the published head,
 * while a HISTORICAL version builds only to be compared against the present
 * one -- an ancestor, and *"in that case you'd be passed a specific version."*
 *
 * Those are two drivers over ONE renderer. The main document goes through the
 * build queue, which settles any revision the head is not an ancestor of as
 * `needs-rebase`; a specific version goes through `ensureHistoricalQuartoPage`,
 * which renders it directly with the build's own `compileQuartoRoot` and caches
 * the page under `history/shadow-<hash7>/quarto/` without publishing anything.
 *
 * THAT CACHE HAD THE SAME DEFECT. It answered from its `.done` marker without
 * checking the page was still there, so deleting a rendered version's bytes
 * made the compare route reply 200 with a URL that 404s at the browser -- the
 * break surfacing one hop from the process that knew.
 */
test('a historical version whose rendered page is gone is rendered again', async (t) => {
  requireRealProjectContent()
  requireScratchSpace(tmpdir())
  const projectsDir = mkdtempSync(join(tmpdir(), 'cache-miss-shadow-'))
  const name = 'cache-miss-compare'
  await initProjectStore(projectsDir)
  t.after(async () => {
    await closeProjectStore()
    rmSync(projectsDir, { recursive: true, force: true })
  })

  const source = join(projectsDir, name, 'source')
  mkdirSync(join(projectsDir, name), { recursive: true })
  cpSync(REAL_SOURCE, source, { recursive: true, verbatimSymlinks: true })
  rmSync(join(source, '_book'), { recursive: true, force: true })

  // A shadow repo holding one EARLIER version of the chapter, differing from
  // the live tree by a sentence that only the old version has. That sentence is
  // what proves the render used the version it was passed rather than today's
  // source -- a render of the live tree would pass every other assertion here.
  const onlyInTheOldVersion = 'This sentence exists only in the earlier version.'
  const repo = join(projectsDir, name, 'shadow-repo')
  mkdirSync(join(repo, dirname(ROOT)), { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'cache miss test')
  cpSync(join(source, '_quarto.yml'), join(repo, '_quarto.yml'))
  writeFileSync(join(repo, ROOT), `${readFileSync(join(source, ROOT), 'utf8')}\n\n${onlyInTheOldVersion}\n`)
  git('add', '-A')
  git('commit', '-q', '-m', 'the earlier version')
  const hash7 = git('rev-parse', 'HEAD').trim().slice(0, 7)

  const first = await ensureHistoricalQuartoPage(name, hash7, ROOT, quiet)
  const page = join(first.dir, first.page)
  const firstBytes = readFileSync(page, 'utf8')
  assert.ok(firstBytes.includes(onlyInTheOldVersion),
    'the compare render is the version it was passed, not the live source')

  // Remove ONLY the rendered page. The marker that says it was rendered stays.
  rmSync(page, { force: true })
  const again = await ensureHistoricalQuartoPage(name, hash7, ROOT, quiet)
  const rebuiltPage = join(again.dir, again.page)
  assert.ok(existsSync(rebuiltPage), 'asking for it again renders it again rather than pointing at bytes that are gone')
  assert.ok(readFileSync(rebuiltPage, 'utf8').includes(onlyInTheOldVersion),
    'and renders that same version, not whatever the live tree now says')

  // A marker that cannot be read is not a cache miss: rendering over it would
  // decide for it which page it stood for.
  const marker = join(first.dir, '.done', `${ROOT.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
  writeFileSync(marker, '{ not json')
  await assert.rejects(() => ensureHistoricalQuartoPage(name, hash7, ROOT, quiet), /render marker at .* is not valid JSON/)
})
