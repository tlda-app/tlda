import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { assemblePreviewCopy, previewManifest } from '../../server/lib/publish-copy.mjs'
import { clientOnlyDifference, prepare, rollback, swap } from './role-client-refresh.mjs'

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
