import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import lockfile from 'proper-lockfile'

import { assemblePreviewCopy, previewManifest } from '../../server/lib/publish-copy.mjs'
import { retainArtifact } from '../../server/lib/build-artifacts.mjs'
import { installPreparedPreview, runPreviewIntegration } from '../../server/lib/preview-integration.mjs'
import { clientOnlyDifference, prepare, refresh, rollback, swap } from './role-client-refresh.mjs'

const TLDA = new URL('../..', import.meta.url).pathname
const CONFIG = join(TLDA, 'config/deployments/preview-store')
const CLASS_SITE_CONFIG = join(TLDA, 'config/deployments/class-site')
const SCRIPT = new URL('./role-client-refresh.mjs', import.meta.url).pathname

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'role-client-refresh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A client build as vite lays it out: index.html naming one hashed entry, plus
// a public file that every build copies unchanged.
function aDist(dir, id, { icon = 'icon' } = {}) {
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), `<html><head><script type="module" src="/assets/index-${id}.js"></script></head><body></body></html>`)
  writeFileSync(join(dir, 'assets', `index-${id}.js`), `console.log(${JSON.stringify(id)})`)
  writeFileSync(join(dir, 'assets', `index-${id}.js.map`), '{}')
  writeFileSync(join(dir, 'favicon.svg'), `<svg>${icon}</svg>`)
  return dir
}

// The served tree: a course page, the build's metadata, and a client from build A.
async function aLiveTree(root) {
  const output = join(root, 'output')
  mkdirSync(join(output, 'static', 'book'), { recursive: true })
  writeFileSync(join(output, 'static', 'book', 'index.html'), '<html><body>course page</body></html>')
  writeFileSync(join(output, 'page-info.json'), JSON.stringify([{ file: 'static/book/index.html', width: 800, height: 1000 }]))
  writeFileSync(join(output, 'document-manifest.json'), JSON.stringify({ version: 1, kind: 'tlda-document', pages: [{ file: 'static/book/index.html', width: 800, height: 1000 }] }))
  const live = join(root, 'static-site')
  const document = { name: 'qtm285', record: { name: 'qtm285', format: 'html' } }
  await assemblePreviewCopy({ outputDir: output, into: live, distDir: aDist(join(root, 'dist-a'), 'AAAA'), configDir: CONFIG, document })
  return live
}

test('prepare changes only app.html and adds the new build assets, keeping the course pages and old assets', async t => {
  const root = scratch(t)
  const live = await aLiveTree(root)
  const before = await previewManifest(live)
  const into = join(root, 'prepared')
  const result = await prepare({ baseline: live, dist: aDist(join(root, 'dist-b'), 'BBBB'), configDir: CONFIG, into })

  assert.equal(result.baselineRoot, before.rootSha256)
  assert.deepEqual(result.added, ['assets/index-BBBB.js'])
  assert.equal(readFileSync(join(into, 'static/book/index.html'), 'utf8'), '<html><body>course page</body></html>')
  assert.ok(existsSync(join(into, 'assets/index-AAAA.js')), 'the old client stays for pages already open')
  assert.match(readFileSync(join(into, 'app.html'), 'utf8'), /index-BBBB\.js/)
  assert.equal((await previewManifest(live)).rootSha256, before.rootSha256, 'the baseline is not touched')
})

test('prepare refuses a build that changes a file other than app.html, and leaves no output', async t => {
  const root = scratch(t)
  const live = await aLiveTree(root)
  const into = join(root, 'prepared')
  await assert.rejects(
    prepare({ baseline: live, dist: aDist(join(root, 'dist-b'), 'BBBB', { icon: 'changed' }), configDir: CONFIG, into }),
    /changed besides app\.html: favicon\.svg/,
  )
  assert.equal(existsSync(into), false)
})

test('prepare refuses a config directory that is not the tree’s own', async t => {
  const root = scratch(t)
  const live = await aLiveTree(root)
  await assert.rejects(
    prepare({ baseline: live, dist: aDist(join(root, 'dist-b'), 'BBBB'), configDir: CLASS_SITE_CONFIG, into: join(root, 'prepared') }),
    /private config differs/,
  )
})

test('the difference check names removals, maps and assets that are not the build’s bytes', () => {
  const file = (path, sha256) => ({ path, sha256 })
  const before = { rootSha256: 'r', files: [file('app.html', '1'), file('static/book/index.html', 'p')] }
  const after = { files: [file('app.html', '2'), file('assets/x.js.map', 'm'), file('assets/y.js', 'forged'), file('extra.txt', 'e')] }
  const dist = { files: [file('assets/y.js', 'built'), file('assets/x.js.map', 'm')] }
  assert.throws(() => clientOnlyDifference(before, after, dist), error =>
    /removed: static\/book\/index\.html/.test(error.message)
    && /added source map: assets\/x\.js\.map/.test(error.message)
    && /added asset differs from the build: assets\/y\.js/.test(error.message)
    && /added outside assets\/: extra\.txt/.test(error.message))
})

test('swap retains the live tree under its root, serves the incoming tree, and rollback restores it', async t => {
  const root = scratch(t)
  const live = await aLiveTree(root)
  const oldRoot = (await previewManifest(live)).rootSha256
  const incoming = join(root, 'static-site.cand-incoming')
  const { preparedRoot } = await prepare({ baseline: live, dist: aDist(join(root, 'dist-b'), 'BBBB'), configDir: CONFIG, into: incoming })
  const retainedDir = join(root, 'retained')

  const swapped = await swap({ live, incoming, expectLive: oldRoot, expectIncoming: preparedRoot, retainedDir })
  assert.equal(swapped.liveRoot, preparedRoot)
  assert.equal((await previewManifest(live)).rootSha256, preparedRoot)
  assert.equal((await previewManifest(join(retainedDir, oldRoot))).rootSha256, oldRoot)
  assert.equal(existsSync(incoming), false)
  assert.equal(existsSync(`${live}.lock`), false, 'the lock is released')

  const restored = await rollback({ live, to: oldRoot, expectLive: preparedRoot, retainedDir })
  assert.equal(restored.liveRoot, oldRoot)
  assert.equal((await previewManifest(live)).rootSha256, oldRoot)
  assert.equal((await previewManifest(join(retainedDir, preparedRoot))).rootSha256, preparedRoot, 'the tree rolled away from is retained too')
  assert.equal(existsSync(`${live}.rollback-incoming`), false)
})

test('swap refuses when the live tree is not the expected one, and changes nothing', async t => {
  const root = scratch(t)
  const live = await aLiveTree(root)
  const liveRoot = (await previewManifest(live)).rootSha256
  const incoming = join(root, 'static-site.cand-incoming')
  const { preparedRoot } = await prepare({ baseline: live, dist: aDist(join(root, 'dist-b'), 'BBBB'), configDir: CONFIG, into: incoming })
  await assert.rejects(
    swap({ live, incoming, expectLive: 'f'.repeat(64), expectIncoming: preparedRoot, retainedDir: join(root, 'retained') }),
    /expected f{64}; nothing was swapped/,
  )
  assert.equal((await previewManifest(live)).rootSha256, liveRoot)
  assert.equal((await previewManifest(incoming)).rootSha256, preparedRoot)
  assert.equal(existsSync(join(root, 'retained')), false)
})

test('the command line prints one JSON result and exits non-zero with the reason on refusal', async t => {
  const root = scratch(t)
  const live = await aLiveTree(root)
  const ok = spawnSync(process.execPath, [SCRIPT, 'prepare', '--baseline', live, '--dist', aDist(join(root, 'dist-b'), 'BBBB'), '--config-dir', CONFIG, '--into', join(root, 'prepared')], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).command, 'prepare')
  const refused = spawnSync(process.execPath, [SCRIPT, 'prepare', '--baseline', live, '--dist', join(root, 'dist-b'), '--config-dir', CONFIG, '--into', join(root, 'prepared')], { encoding: 'utf8' })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /prepared output already exists/)
})

function refreshOptions(root, live) {
  return { live, statePath: join(root, 'actual-shared-state.json'), dist: aDist(join(root, 'dist-b'), 'BBBB'),
    configDir: CONFIG, into: join(root, 'incoming'), retainedDir: join(root, 'retained') }
}

function assertUnlocked({ live, statePath }) {
  assert.equal(existsSync(`${statePath}.lock`), false, 'the actual shared STATE lock is released')
  assert.equal(existsSync(`${live}.lock`), false, 'the LIVE lock is released')
}

test('refresh requires an explicit shared state path before touching the tree', async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const before = await previewManifest(live)
  await assert.rejects(refresh({ ...options, statePath: undefined }), /requires --state-path/)
  assert.deepEqual(await previewManifest(live), before)
  assert.equal(existsSync(options.into), false)
  assertUnlocked(options)
})

test('refresh locks STATE before LIVE even before the shared state file exists, then releases both', async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const originalLock = lockfile.lock, acquired = [], released = []
  t.mock.method(lockfile, 'lock', async (path, settings) => {
    acquired.push(path)
    assert.deepEqual(settings, { realpath: false, stale: 120000, update: 15000,
      retries: { retries: 20, minTimeout: 250, maxTimeout: 2000 } })
    const release = await originalLock(path, settings)
    return async () => { released.push(path); await release() }
  })
  const result = await refresh(options)
  assert.deepEqual(acquired, [options.statePath, live], 'no recursive lock acquisition')
  assert.deepEqual(released, [live, options.statePath])
  assert.equal(result.statePath, options.statePath)
  assert.equal(result.previousRoot, result.baselineRoot)
  assert.equal(result.liveRoot, result.preparedRoot)
  assert.equal((await previewManifest(result.retained)).rootSha256, result.baselineRoot)
  assert.equal(existsSync(options.statePath), false, 'locking does not create publication state')
  assertUnlocked(options)
})

test('a LIVE acquisition failure releases the already acquired actual STATE lock', async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const before = await previewManifest(live), originalLock = lockfile.lock
  t.mock.method(lockfile, 'lock', async (path, settings) => {
    if (path === live) throw Object.assign(new Error(`controlled LIVE acquisition failure at ${live}`), { code: 'ELOCKED' })
    return originalLock(path, settings)
  })
  await assert.rejects(refresh(options), /controlled LIVE acquisition failure/)
  assert.deepEqual(await previewManifest(live), before)
  assert.equal(existsSync(options.into), false)
  assertUnlocked(options)
})

for (const failure of ['content', 'config']) {
  test(`refresh refuses a ${failure} change, preserves the tree and releases both locks`, async t => {
    const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
    const before = await previewManifest(live)
    if (failure === 'content') writeFileSync(join(options.dist, 'favicon.svg'), 'changed public file')
    else options.configDir = CLASS_SITE_CONFIG
    await assert.rejects(refresh(options), failure === 'content' ? /changed besides app\.html/ : /private config differs/)
    assert.deepEqual(await previewManifest(live), before)
    assert.equal(existsSync(options.into), false, 'rejected preparation is removed')
    assert.equal(existsSync(options.retainedDir), false)
    assertUnlocked(options)
  })
}

test('release failure still attempts every lock release and preserves the original refusal', async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const before = await previewManifest(live)
  writeFileSync(join(options.dist, 'favicon.svg'), 'rejected content change')
  const originalLock = lockfile.lock, released = []
  t.mock.method(lockfile, 'lock', async (path, settings) => {
    const release = await originalLock(path, settings)
    return async () => {
      released.push(path)
      await release()
      if (path === live) throw new Error(`controlled release failure at ${live}`)
    }
  })
  await assert.rejects(refresh(options), error => error instanceof AggregateError
    && /changed besides app\.html: favicon\.svg/.test(error.message)
    && /controlled release failure/.test(error.message) && error.errors.length === 2)
  assert.deepEqual(released, [live, options.statePath])
  assert.deepEqual(await previewManifest(live), before)
  assertUnlocked(options)
})

async function normalPublisher(root, options) {
  const live = options.live
  const courseDir = join(root, 'course'), projectsDir = join(root, 'projects'), storeRoot = join(root, 'store')
  for (const path of [courseDir, projectsDir, storeRoot, join(courseDir, 'bin'), join(projectsDir, 'a')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(courseDir, 'index.qmd'), '# Course\n')
  // Filesystem protocol input, not a UI acceptance surface. The ordinary
  // installer still runs its linker, renderer, manifest, swap and state path.
  writeFileSync(join(courseDir, 'bin/render-landing-page.py'),
    'from pathlib import Path\nimport sys\na=[x for x in sys.argv[1:] if x!="--cumulative"]\np=Path(a[1]); p.mkdir(parents=True,exist_ok=True); (p/"index.html").write_text("<html><body>Course</body></html>")\n')
  const artifact = join(root, 'artifact')
  mkdirSync(join(artifact, 'chapters'), { recursive: true })
  writeFileSync(join(artifact, 'chapters/a.html'), '<html><body>Member output</body></html>')
  await retainArtifact({ project: 'a', root: 'chapters/a.qmd', branch: 'main', fromDir: artifact,
    sourceRevision: 'a'.repeat(40), storeRoot })
  const writerOptions = { courseDir, projectsDir, storeRoot, staticDir: live, distDir: options.dist,
    configDir: CONFIG, statePath: options.statePath, spec: { documents: ['chapters/a.qmd'], decks: [], assets: [],
      outputs: [{ source: 'chapters/a.qmd', file: 'chapters/a.html' }] }, log: () => {} }
  const install = prepared => installPreparedPreview({ ...prepared, publicationConfigDir: CLASS_SITE_CONFIG, log: () => {} })
  return { writerOptions, install, artifact, storeRoot }
}

test('normal publisher overlap is excluded across refresh and publication succeeds again after release', { timeout: 30000 }, async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const { writerOptions, install, artifact, storeRoot } = await normalPublisher(root, options)
  let enterWriter, finishWriter
  const entered = new Promise(resolve => { enterWriter = resolve }), finish = new Promise(resolve => { finishWriter = resolve })
  const writer = runPreviewIntegration({ ...writerOptions, publishPrepared: async prepared => {
    enterWriter()
    await finish
    return install(prepared)
  } })
  writer.catch(() => {})
  t.after(() => finishWriter())
  await entered
  const originalLock = lockfile.lock
  let enterRefresh
  const attempted = new Promise(resolve => { enterRefresh = resolve })
  t.mock.method(lockfile, 'lock', async (path, settings) => {
    if (path === options.statePath) enterRefresh()
    return originalLock(path, settings)
  })
  const refreshing = refresh(options)
  refreshing.catch(() => {})
  t.after(async () => { await Promise.allSettled([writer, refreshing]) })
  let assertionFailure
  try {
    await attempted
    assert.equal(existsSync(options.into), false, 'refresh cannot prepare while the normal writer owns STATE')
  } catch (error) {
    assertionFailure = error
  } finally {
    finishWriter()
  }
  if (assertionFailure) {
    await Promise.allSettled([writer, refreshing])
    throw assertionFailure
  }
  const firstPublication = await writer
  assert.equal(firstPublication.delivered, true, 'positive control: normal writer really installed its member')
  const result = await refreshing
  assert.equal(result.baselineRoot, firstPublication.root, 'refresh takes its baseline after the overlapping publication')
  assert.match(readFileSync(join(live, 'app.html'), 'utf8'), /index-BBBB\.js/)
  assert.ok(existsSync(join(live, 'static/book/chapters/a.html')))
  assertUnlocked(options)
  await retainArtifact({ project: 'a', root: 'chapters/a.qmd', branch: 'main', fromDir: artifact,
    sourceRevision: 'b'.repeat(40), storeRoot })
  const later = await runPreviewIntegration({ ...writerOptions, publishPrepared: install })
  assert.equal(later.delivered, true, 'positive control: ordinary publication continues after client locks release')
  assert.match(readFileSync(join(live, 'app.html'), 'utf8'), /index-BBBB\.js/, 'normal publication preserves the refreshed client')
  assertUnlocked(options)
})

test('normal writer starting during refresh waits until the new client is served', { timeout: 30000 }, async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const { writerOptions, install } = await normalPublisher(root, options)
  const originalLock = lockfile.lock
  let writer, stateRequests = 0, writerAcquiredState = false, clientReleasedState = false
  t.mock.method(lockfile, 'lock', async (path, settings) => {
    if (path === options.statePath) {
      const request = ++stateRequests
      const release = await originalLock(path, settings)
      if (request === 2) writerAcquiredState = true
      return async () => {
        try {
          if (request === 1) {
            assert.equal(stateRequests, 2, 'the normal writer attempted STATE during refresh')
            assert.equal(writerAcquiredState, false, 'the writer could not acquire STATE during prepare/swap')
            assert.match(readFileSync(join(live, 'app.html'), 'utf8'), /index-BBBB\.js/,
              'STATE is held until the new client is actually served')
            clientReleasedState = true
          }
        } finally {
          await release()
        }
      }
    }
    const release = await originalLock(path, settings)
    if (path === live && !writer) {
      writer = runPreviewIntegration({ ...writerOptions, publishPrepared: async prepared => {
        assert.equal(clientReleasedState, true, 'normal installer cannot enter before client STATE release')
        assert.match(readFileSync(join(live, 'app.html'), 'utf8'), /index-BBBB\.js/)
        return install(prepared)
      } })
      writer.catch(() => {}) // A counterfactual is still awaited below after cleanup.
    }
    return release
  })
  try {
    const result = await refresh(options)
    assert.ok(writer, 'a real normal publisher overlapped the client operation')
    assert.equal(result.liveRoot, result.preparedRoot)
    const published = await writer
    assert.equal(published.delivered, true, 'positive control: the normal writer really publishes after release')
    assert.match(readFileSync(join(live, 'app.html'), 'utf8'), /index-BBBB\.js/)
    assert.ok(existsSync(join(live, 'static/book/chapters/a.html')))
  } finally {
    await writer?.catch(() => {})
  }
  assertUnlocked(options)
})

test('refresh preserves actual retained publication and HW6 bytes', {
  skip: !process.env.TLDA_CLIENT_REFRESH_RETAINED_MANIFEST || !process.env.TLDA_CLIENT_REFRESH_RETAINED_PAGE,
}, async t => {
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const page = join(live, 'static/book/homework/homework-06.html')
  mkdirSync(join(live, 'static/book/homework'), { recursive: true })
  writeFileSync(page, readFileSync(process.env.TLDA_CLIENT_REFRESH_RETAINED_PAGE))
  writeFileSync(join(live, 'manifest.json'), readFileSync(process.env.TLDA_CLIENT_REFRESH_RETAINED_MANIFEST))
  const before = await previewManifest(live), state = '{"handledInputFingerprint":"retained unchanged"}\n'
  writeFileSync(options.statePath, state)
  const result = await refresh(options), after = await previewManifest(live)
  for (const file of before.files.filter(file => file.path !== 'app.html')) {
    assert.deepEqual(after.files.find(next => next.path === file.path), file, `preserves ${file.path}`)
  }
  assert.equal(readFileSync(options.statePath, 'utf8'), state)
  assert.equal((await previewManifest(result.retained)).rootSha256, before.rootSha256)
  assertUnlocked(options)
})

test('refresh real CLI/help register the explicit state path and complete a filesystem operation', async t => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /refresh\s+--live .*--state-path/)
  const root = scratch(t), live = await aLiveTree(root), options = refreshOptions(root, live)
  const args = ['--live', live, '--dist', options.dist, '--config-dir', options.configDir,
    '--into', options.into, '--retained-dir', options.retainedDir]
  const refused = spawnSync(process.execPath, [SCRIPT, 'refresh', ...args], { encoding: 'utf8' })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /requires --state-path/)
  const result = spawnSync(process.execPath, [SCRIPT, 'refresh', ...args, '--state-path', options.statePath], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).statePath, options.statePath)
  assertUnlocked(options)
})
