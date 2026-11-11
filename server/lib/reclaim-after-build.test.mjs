/**
 * **A completed build evicts retained artifacts across the whole store, by the
 * existing rule, and reclaims idle shared renv libraries.**
 *
 * The store is laid out as `retainArtifact` and `referenceArtifactOnBranch`
 * write it, with retention times set in provenance. The reclaim runs as the
 * worker starts it: `reclaimAfterBuild` spawning `bin/reclaim-build-caches.mjs`.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import lockfile from 'proper-lockfile'

import { artifactDir, artifactStoreDir, readArtifact, rootStoreDir, withArtifactSelectionLock } from './build-artifacts.mjs'
import { reclaimAfterBuild } from './reclaim-after-build.mjs'
import { prepareRenvEnvironment, RENV_LOCK_OPTIONS } from './build-renv.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'reclaim-build-caches.mjs')
const DAY = 86400000

function build(storeRoot, project, root, branch, buildId, daysOld, { output = true } = {}) {
  const dir = artifactDir(project, root, branch, buildId, storeRoot)
  mkdirSync(output ? join(dir, 'output') : dir, { recursive: true })
  if (output) writeFileSync(join(dir, 'output', 'page.html'), buildId)
  writeFileSync(join(dir, 'provenance.json'), JSON.stringify({
    project, root, branch, buildId, sourceRevision: `rev-${buildId}`,
    retainedAt: new Date(Date.now() - daysOld * DAY).toISOString(),
  }))
  return dir
}

function select(storeRoot, project, root, branch, buildId, extra = {}) {
  mkdirSync(rootStoreDir(project, root, branch, storeRoot), { recursive: true })
  writeFileSync(join(rootStoreDir(project, root, branch, storeRoot), 'selected.json'), JSON.stringify({ buildId, root, ...extra }))
}

// The worker's spawn, with output piped here instead of inherited, so the
// test reads what the executor log would. The helper unrefs its child so the
// worker can exit first; here the test is waiting on that child, so it stays
// referenced, or node:test sees an idle loop and cancels every test.
const piped = (command, args, options) => {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  child.unref = () => child
  return child
}

function reclaim(storeRoot, project, onOutput = () => {}, renvRoot = join(storeRoot, 'renv-libraries')) {
  return new Promise(resolve => {
    const logged = []
    const child = reclaimAfterBuild({ project, storeRoot, renvRoot, log: line => logged.push(line), spawnProcess: piped })
    assert.ok(child, 'retained artifacts or renv libraries start a reclaim')
    let out = ''
    child.stdout.on('data', chunk => { out += chunk; onOutput(out) })
    child.stderr.on('data', chunk => { out += chunk })
    // After the helper's own exit listener, which was registered first.
    child.on('exit', code => setImmediate(() => resolve({ code, out, logged })))
  })
}

const store = () => mkdtempSync(join(tmpdir(), 'reclaim-after-build-'))

test('the keep rule, per project: selected, newest with output, and selections on other branches stay', async () => {
  const root = store()
  try {
    const chapter = 'chapters/chapter-a.qmd'
    const keep = {
      selected: build(root, 'book', chapter, 'main', 'selected', 30),
      newest: build(root, 'book', chapter, 'main', 'newest', 20),
      recent: build(root, 'book', 'decks/deck.qmd', 'main', 'recent', 2),
      // Selected only from another branch's selection, by reference.
      referenced: build(root, 'book', 'notes.qmd', 'main', 'referenced', 40),
      referencedNewest: build(root, 'book', 'notes.qmd', 'main', 'notes-newest', 30),
    }
    select(root, 'book', chapter, 'main', 'selected')
    select(root, 'book', 'notes.qmd', 'draft', 'referenced', { fromBranch: 'main' })
    const gone = {
      old: build(root, 'book', chapter, 'main', 'old', 25),
      // Newer than `newest` but with no output: not what a reader falls back
      // to, so it neither stays nor shields anything older.
      empty: build(root, 'book', chapter, 'main', 'empty', 10, { output: false }),
      unreferenced: build(root, 'book', 'notes.qmd', 'main', 'unreferenced', 35),
    }
    const { code, out, logged } = await reclaim(root, 'book')
    assert.equal(code, 0, out)
    assert.deepEqual(logged, [], 'a clean reclaim reports nothing through the worker')
    for (const [name, dir] of Object.entries(keep)) assert.ok(existsSync(dir), `${name} stays:\n${out}`)
    for (const [name, dir] of Object.entries(gone)) assert.ok(!existsSync(dir), `${name} is removed:\n${out}`)
    assert.match(out, /removed 3 dirs/)
    assert.match(out, /- \[artifact\] .*old .*not selected \(selected\), not newest \(newest\)/)
    // The reader's view is unchanged: the selection still resolves to bytes.
    assert.equal(readArtifact('book', chapter, 'main', { storeRoot: root }).buildId, 'selected')
    assert.equal(readArtifact('book', 'notes.qmd', 'draft', { storeRoot: root }).buildId, 'referenced')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every save of a deck being edited is evicted but the selected and the newest, however recent', async () => {
  const root = store()
  try {
    const deck = 'decks/deck.qmd'
    // Saves from the last hour: no age keeps any of them.
    const saves = [5, 4, 3, 2].map(hours => build(root, 'deck', deck, 'main', `save-${hours}h`, hours / 24))
    const selected = build(root, 'deck', deck, 'main', 'selected', 6 / 24)
    select(root, 'deck', deck, 'main', 'selected')
    const newest = build(root, 'deck', deck, 'main', 'newest', 1 / 24)
    const { code, out } = await reclaim(root, 'deck')
    assert.equal(code, 0, out)
    for (const dir of saves) assert.ok(!existsSync(dir), `${dir} is evicted:\n${out}`)
    assert.ok(existsSync(selected), out)
    assert.ok(existsSync(newest), out)
    assert.match(out, /artifacts  6 builds with a retention time in 1 project\(s\); the rule keeps 2 \(selected, or newest with output\)/)
    assert.equal(readArtifact('deck', deck, 'main', { storeRoot: root }).buildId, 'selected')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a selection that cannot be read keeps every build of its root', async () => {
  const root = store()
  try {
    const old = build(root, 'book', 'a.qmd', 'main', 'old', 30)
    build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    writeFileSync(join(rootStoreDir('book', 'a.qmd', 'main', root), 'selected.json'), '{ not json')
    const { code, out } = await reclaim(root, 'book')
    assert.equal(code, 0, out)
    assert.ok(existsSync(old), out)
    assert.match(out, /keeping every build of book a\.qmd: the selection at .* is unreadable/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a build selected between the scan and its removal stays', async () => {
  const root = store()
  try {
    build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    const old = build(root, 'book', 'a.qmd', 'main', 'old', 30)
    // Held from before the reclaim starts, so it plans `old` and then waits
    // here; the selection is written inside the lock, as a selector writes it.
    let selected
    const selectedOld = new Promise(resolve => { selected = resolve })
    const holding = withArtifactSelectionLock('book', root, () => selectedOld)
    let wrote = false
    const run = reclaim(root, 'book', out => {
      if (wrote || !/- \[artifact\] .*\/old /.test(out)) return
      wrote = true
      select(root, 'book', 'a.qmd', 'draft', 'old', { fromBranch: 'main' })
      selected()
    })
    await holding
    const { code, out } = await run
    assert.equal(code, 0, out)
    assert.ok(wrote, `the reclaim planned to remove old:\n${out}`)
    assert.ok(existsSync(old), out)
    assert.match(out, /kept .*\/old: selected or newest since the scan/)
    assert.match(out, /removed 0 dirs/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a project whose directories cannot all be listed has nothing removed', async () => {
  const root = store()
  const draft = rootStoreDir('book', 'a.qmd', 'draft', root)
  try {
    build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    const old = build(root, 'book', 'a.qmd', 'main', 'old', 30)
    // The selection that keeps `old` sits on a branch this run cannot read.
    select(root, 'book', 'a.qmd', 'draft', 'old', { fromBranch: 'main' })
    chmodSync(dirname(draft), 0o000)
    const { code, out } = await reclaim(root, 'book')
    assert.equal(code, 0, out)
    assert.ok(existsSync(old), out)
    assert.match(out, /removing nothing of book: could not list .*draft.*EACCES/)
  } finally {
    chmodSync(dirname(draft), 0o755)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a removal that fails exits non-zero and says so with its project', async () => {
  const root = store()
  const rootDir = rootStoreDir('book', 'a.qmd', 'main', root)
  try {
    build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    build(root, 'book', 'a.qmd', 'main', 'old', 30)
    // `old` can still be listed and judged, but not removed.
    chmodSync(rootDir, 0o555)
    const { code, out, logged } = await reclaim(root, 'book')
    assert.equal(code, 1, out)
    assert.match(out, /FAILED .*\/old/)
    // Said by the reclaim itself, for when the worker has already exited, and
    // by the helper when it is still there to hear it.
    assert.match(out, /\[reclaim\] every project: exited with code 1/)
    assert.deepEqual(logged, ['[reclaim] book: retained-artifact reclaim exited with code 1'])
  } finally {
    chmodSync(rootDir, 0o755)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlinked project store is not followed', async () => {
  const root = store()
  const outside = store()
  try {
    build(outside, 'book', 'a.qmd', 'main', 'newest', 20)
    const old = build(outside, 'book', 'a.qmd', 'main', 'old', 30)
    mkdirSync(join(root, '.build-artifacts'), { recursive: true })
    symlinkSync(artifactStoreDir('book', outside), artifactStoreDir('book', root))
    const run = spawnSync(process.execPath, [SCRIPT, '--executor-cache', root, '--project', 'book', '--apply'], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.ok(existsSync(old), run.stdout)
    assert.match(run.stdout, /skipping .*book: not a real directory \(a symlink\)/)
    // Nor by the whole-store run.
    const all = spawnSync(process.execPath, [SCRIPT, '--executor-cache', root, '--projects', join(root, 'none'), '--apply'], { encoding: 'utf8' })
    assert.equal(all.status, 0, all.stderr)
    assert.ok(existsSync(old), all.stdout)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a build of unknown age stays', async () => {
  const root = store()
  try {
    build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    const garbled = build(root, 'book', 'a.qmd', 'main', 'garbled', 30)
    writeFileSync(join(garbled, 'provenance.json'), JSON.stringify({ retainedAt: 'last tuesday' }))
    const missing = build(root, 'book', 'a.qmd', 'main', 'missing', 30)
    rmSync(join(missing, 'provenance.json'))
    const { code, out } = await reclaim(root, 'book')
    assert.equal(code, 0, out)
    assert.ok(existsSync(garbled), out)
    assert.ok(existsSync(missing), out)
    assert.match(out, /keeping .*\/garbled: no readable retention time/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a retain in flight is never taken for the newest build', async () => {
  const root = store()
  try {
    const newest = build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    build(root, 'book', 'a.qmd', 'main', 'older', 30)
    mkdirSync(join(rootStoreDir('book', 'a.qmd', 'main', root), 'next.incoming-abc123', 'build', 'output'), { recursive: true })
    const { out } = await reclaim(root, 'book')
    assert.ok(existsSync(newest), out)
    assert.ok(existsSync(join(rootStoreDir('book', 'a.qmd', 'main', root), 'next.incoming-abc123')), out)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a build evicts every project\'s old builds, so a project that stopped building is evicted too', async () => {
  const root = store()
  try {
    build(root, 'book', 'a.qmd', 'main', 'newest', 20)
    const mine = build(root, 'book', 'a.qmd', 'main', 'old', 30)
    // A project that has not built since: only another project's build
    // reaches it.
    const idleNewest = build(root, 'idle', 'a.qmd', 'main', 'newest', 60)
    const idleSelected = build(root, 'idle', 'a.qmd', 'main', 'selected', 90)
    select(root, 'idle', 'a.qmd', 'main', 'selected')
    const theirs = build(root, 'idle', 'a.qmd', 'main', 'old', 80)
    // An idle workspace, which only the manual run with --projects takes.
    mkdirSync(join(root, 'stale', 'source'), { recursive: true })
    const { code, out } = await reclaim(root, 'book')
    assert.equal(code, 0, out)
    assert.ok(!existsSync(mine), out)
    assert.ok(!existsSync(theirs), out)
    assert.ok(existsSync(idleNewest), out)
    assert.ok(existsSync(idleSelected), out)
    assert.equal(readArtifact('idle', 'a.qmd', 'main', { storeRoot: root }).buildId, 'selected')
    assert.ok(existsSync(join(root, 'stale')), out)
    assert.match(out, /APPLY .* artifacts of every project$/m)
    assert.match(out, /removed 2 dirs/)
    assert.match(out, /artifacts  5 builds with a retention time in 2 project\(s\); the rule keeps 3/)
    // --project still narrows the rule to one project.
    const later = build(root, 'idle', 'a.qmd', 'main', 'later-old', 70)
    const one = spawnSync(process.execPath, [SCRIPT, '--executor-cache', root, '--project', 'book', '--apply'], { encoding: 'utf8' })
    assert.equal(one.status, 0, one.stderr)
    assert.ok(existsSync(later), one.stdout)
    // The manual run with --projects still takes idle workspaces too.
    const all = spawnSync(process.execPath, [SCRIPT, '--executor-cache', root, '--projects', join(root, 'none')], { encoding: 'utf8' })
    assert.equal(all.status, 0, all.stderr)
    assert.match(all.stdout, /artifact\s+1 dirs/)
    assert.match(all.stdout, /workspace\s+1 dirs/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a reclaim that cannot start, or fails, is logged and never thrown to the build', async () => {
  const root = store()
  try {
    build(root, 'book', 'a.qmd', 'main', 'newest', 1)
    const logged = []
    assert.equal(reclaimAfterBuild({ project: 'book', storeRoot: root, log: line => logged.push(line), spawnProcess: () => { throw new Error('spawn EAGAIN') } }), null)
    assert.match(logged.join('\n'), /\[reclaim\] book: retained-artifact reclaim did not start: spawn EAGAIN/)
    // A process that never starts reports through its error event, after the
    // helper has returned.
    const absent = reclaimAfterBuild({ project: 'book', storeRoot: root, log: line => logged.push(line),
      spawnProcess: (command, args, options) => spawn(join(root, 'no-such-node'), args, options) })
    await new Promise(resolve => absent.on('error', () => setImmediate(resolve)))
    assert.match(logged.at(-1), /\[reclaim\] book: retained-artifact reclaim did not start: spawn .*no-such-node ENOENT/)
    // One that starts and fails is its own exit status, seen by nobody else.
    const failing = reclaimAfterBuild({ project: 'book', storeRoot: root, log: line => logged.push(line),
      spawnProcess: (command, args, options) => piped(command, ['-e', 'process.exit(3)'], options) })
    assert.equal(await new Promise(resolve => failing.on('exit', resolve)), 3)
    assert.match(logged.at(-1), /\[reclaim\] book: retained-artifact reclaim exited with code 3/)
    // A store nothing has retained into starts nothing, and says where it looked.
    const empty = store()
    try {
      const renvRoot = join(empty, 'renv-libraries')
      assert.equal(reclaimAfterBuild({ project: 'latex-paper', storeRoot: empty, renvRoot, log: line => logged.push(line) }), null)
      assert.equal(logged.at(-1), `[reclaim] latex-paper: nothing to evict, no retained-artifact store at ${join(empty, '.build-artifacts')} or renv cache at ${renvRoot}`)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the real reclaim command removes idle renv libraries, preserves restores and reuse, and allows a cold restore', async t => {
  const root = store()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // A server-forked worker's renv root differs from its artifact store. This
  // must fail if the post-build command forgets to pass the render's cache root.
  const cache = join(root, 'runtime-cache')
  const sweep = () => reclaim(root, 'book', undefined, cache)
  const projectDir = join(root, 'source')
  mkdirSync(projectDir)
  writeFileSync(join(projectDir, 'renv.lock'), JSON.stringify({ R: { Version: '4.6.1' }, Packages: {} }))
  let restores = 0
  const prepare = () => prepareRenvEnvironment({ projectDir, name: 'book', cacheRoot: cache, env: {}, log() {},
    run: async (_file, args) => {
      if (args[2].startsWith('cat(')) return { stdout: '4.6.1\nexample-platform\n/example/R/bin' }
      restores++
      return { stdout: '' }
    },
  })
  const { RENV_PATHS_LIBRARY: library } = await prepare()
  const old = new Date(Date.now() - 10 * DAY)
  const age = path => utimesSync(path, old, old)
  age(library)
  // Both a failed restore without a ready marker and the retired project-keyed
  // layout must expire too, otherwise the repair leaves permanent disk usage.
  const abandoned = join(cache, 'a'.repeat(64))
  const legacyProject = join(cache, 'b'.repeat(64))
  const legacy = join(legacyProject, 'c'.repeat(64), 'd'.repeat(64))
  for (const path of [abandoned, legacy]) {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package-data'), 'regenerable')
    age(path)
  }
  const outside = join(root, 'outside')
  mkdirSync(outside)
  age(outside)
  symlinkSync(outside, join(cache, 'e'.repeat(64)))
  const args = [SCRIPT, '--executor-cache', root, '--renv-cache', cache, '--project', 'book', '--list']
  const dry = spawnSync(process.execPath, args, { encoding: 'utf8' })
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /renv\s+3 dirs/)
  for (const path of [library, abandoned, legacy]) assert.ok(existsSync(path), 'dry run removes nothing')

  const release = await lockfile.lock(library, RENV_LOCK_OPTIONS)
  try {
    const result = await sweep()
    assert.equal(result.code, 0, result.out)
    assert.ok(existsSync(library), 'a restore lock prevents eviction')
    assert.ok(!existsSync(abandoned), 'a failed restore expires')
    assert.ok(!existsSync(legacyProject), 'the old layout and its empty parents expire')
    assert.ok(existsSync(outside), 'symlinks are not followed')
    assert.match(result.out, /removed 2 dirs/)
  } finally {
    await release()
  }
  await prepare()
  assert.equal(restores, 1, 'reuse needs no restore')
  const recent = await sweep()
  assert.equal(recent.code, 0, recent.out)
  assert.ok(existsSync(library), 'reuse refreshes the idle age')
  age(library)
  const idle = await sweep()
  assert.equal(idle.code, 0, idle.out)
  assert.ok(!existsSync(library), 'the library expires when idle again')
  await prepare()
  assert.equal(restores, 2, 'an evicted library is restored on demand')
})
