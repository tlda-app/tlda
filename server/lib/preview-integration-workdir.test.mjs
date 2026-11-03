/**
 * The staging directory's fate when a run is interrupted.
 *
 * A test that throws inside the run reaches the `finally` and cleans up, so it
 * cannot fail for this defect. These tests kill the owning process instead:
 * SIGKILL unwinds nothing, which is the case that stranded ~2.97 GB per run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import {
  PREVIEW_WORKDIR_KEPT_MARKER, PREVIEW_WORKDIR_STALE_MS,
  claimPreviewWorkDir, previewWorkDirClaimPath, sweepPreviewWorkDirs,
} from './preview-integration.mjs'

const here = dirname(fileURLToPath(import.meta.url))

function workRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-workdir-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function stagingDirs(root) {
  return readdirSync(root).filter(name => /^tlda-preview-integration-\d+-\d+$/.test(name)).sort()
}

/**
 * Claim a staging directory in a child process, then SIGKILL it. Returns the
 * stranded directory, which no `finally` ever ran for.
 */
function strandedByKill(root, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(here, 'preview-integration-workdir.claim-child.mjs'), root], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    child.stdout.on('data', chunk => {
      out += chunk
      if (!out.includes('\n')) return
      const workDir = out.split('\n')[0]
      child.kill('SIGKILL')
      child.on('exit', (code, signal) => {
        if (signal !== 'SIGKILL') return reject(new Error(`fixture exited ${code}/${signal} instead of being killed`))
        resolve(workDir)
      })
    })
    child.on('error', reject)
  })
}

/** Advance the clock for the dead owner's claim rather than sleeping out the stale window. */
function expireClaim(workDir) {
  const claim = previewWorkDirClaimPath(workDir)
  assert.equal(existsSync(claim), true, 'the killed owner left its claim behind')
  const past = (Date.now() - PREVIEW_WORKDIR_STALE_MS * 2) / 1000
  utimesSync(claim, past, past)
}

test('a staging directory stranded by SIGKILL is reclaimed by the next run', async t => {
  const root = workRoot(t)
  const stranded = await strandedByKill(root)
  assert.deepEqual(stagingDirs(root), [stranded.split('/').pop()], 'the kill left the staging tree behind')
  assert.equal(existsSync(join(stranded, 'linked')), true, 'with its staged contents')
  expireClaim(stranded)

  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.deepEqual(swept, [stranded])
  assert.equal(existsSync(stranded), false, 'the stranded staging directory is gone')
  assert.deepEqual(stagingDirs(root), [])
})

test('an active run keeps its staging directory through a concurrent sweep', async t => {
  const root = workRoot(t)
  const active = await claimPreviewWorkDir(root, { log: () => {} })
  t.after(() => active.release())

  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.deepEqual(swept, [], 'a held staging directory is not swept')
  assert.equal(existsSync(active.workDir), true, "the active run's staging directory survives")

  // And it is released and reclaimable once that run finishes.
  await active.release()
  assert.equal(existsSync(active.workDir), false, 'the finished run removed its own staging directory')
})

test('a directory kept by TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR survives the sweep', async t => {
  const root = workRoot(t)
  const kept = await strandedByKill(root, { TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR: '1' })
  assert.equal(existsSync(join(kept, PREVIEW_WORKDIR_KEPT_MARKER)), true,
    'the kept directory is marked at creation, so an interrupted kept run is still evidence')
  expireClaim(kept)

  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.deepEqual(swept, [], 'deliberately kept evidence is not swept')
  assert.equal(existsSync(kept), true, 'the kept staging directory is still there')
})

test('a sweep leaves unrelated entries in the work root alone', async t => {
  const root = workRoot(t)
  mkdirSync(join(root, 'tlda-preview-integration-not-a-run'))
  mkdirSync(join(root, 'some-other-tool-1793728412836-12345'))
  writeFileSync(join(root, 'tlda-preview-integration-1793728412836-99999'), 'a file, not a staging tree')

  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.deepEqual(swept, [])
  assert.deepEqual(readdirSync(root).sort(), [
    'some-other-tool-1793728412836-12345',
    'tlda-preview-integration-1793728412836-99999',
    'tlda-preview-integration-not-a-run',
  ])
})

test('a sweep of a work root with nothing in it reports nothing', async t => {
  assert.deepEqual(await sweepPreviewWorkDirs(workRoot(t), { log: () => {} }), [])
})

/**
 * The creation race, which the state lock does not close.
 *
 * `runPreviewIntegration` locks `statePath`, so it serializes only callers
 * given the same state path, while `workRoot` defaults to `tmpdir()` for every
 * run on the box. Two runners with different state paths therefore share a
 * work root and take different locks, so these controls use the shared work
 * root with no serialization at all — which is exactly what that configuration
 * permits.
 */
test('an unserialized sweep concurrent with a claim disturbs neither', async t => {
  const root = workRoot(t)
  for (let attempt = 0; attempt < 50; attempt++) {
    const lines = []
    const [claimed, swept] = await Promise.all([
      claimPreviewWorkDir(root, { log: () => {} }),
      sweepPreviewWorkDirs(root, { log: line => lines.push(line) }),
    ])
    assert.equal(existsSync(claimed.workDir), true, `attempt ${attempt}: the claimed staging tree survived the sweep`)
    assert.equal(swept.includes(claimed.workDir), false, `attempt ${attempt}: it was not reclaimed`)
    assert.equal(await lockfile.check(claimed.workDir, { realpath: false, stale: PREVIEW_WORKDIR_STALE_MS }), true,
      `attempt ${attempt}: the claim is held`)
    // Also assert the tree is not reported as unmanaged, which is how a tree
    // created before its claim would be classified.
    //
    // WHAT THIS TEST DOES NOT ESTABLISH: it does not prove the claim-before-
    // mkdir ordering. Reversing that ordering in the product leaves this test
    // green, because `Promise.all` does not reliably interleave the sweep into
    // the window between the two. The ordering is sound by construction, and
    // the window's safety under either ordering is established deterministically
    // instead, by the two tests below that build the window's state directly: a
    // claim with no tree under it is left alone, and a tree with no claim is
    // preserved and reported rather than removed.
    assert.deepEqual(lines.filter(line => line.includes(claimed.workDir)), [],
      `attempt ${attempt}: the sweep did not report the claimed tree as unmanaged`)
    await claimed.release()
  }
})

test('a sweep in the window before the tree exists leaves the claim alone', async t => {
  const root = workRoot(t)
  // The state a run is in between taking its claim and creating its tree.
  const workDir = join(root, `tlda-preview-integration-${Date.now()}-1`)
  const release = await lockfile.lock(workDir, { realpath: false, stale: PREVIEW_WORKDIR_STALE_MS, update: 15000 })
  t.after(() => release().catch(() => {}))
  assert.equal(existsSync(workDir), false, 'the tree does not exist yet')

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [])
  assert.equal(existsSync(previewWorkDirClaimPath(workDir)), true, 'the held claim survives')
  // And the run then proceeds normally.
  mkdirSync(workDir, { recursive: true })
  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [])
  assert.equal(existsSync(workDir), true, 'the tree it went on to create is not swept either')
})

test('a claim stranded in that window with no tree under it is cleared once stale', async t => {
  const root = workRoot(t)
  const workDir = join(root, `tlda-preview-integration-${Date.now()}-2`)
  await lockfile.lock(workDir, { realpath: false, stale: PREVIEW_WORKDIR_STALE_MS, update: 15000 })
  expireClaim(workDir)

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [],
    'no staging tree was reclaimed, because none was ever created')
  assert.equal(existsSync(previewWorkDirClaimPath(workDir)), false, 'the stale claim is cleared')
  assert.deepEqual(readdirSync(root), [])
})

/**
 * Trees created before this mechanism existed carry no claim. Neither does a
 * tree the old code deliberately kept, so absence of a claim cannot be read as
 * abandonment.
 */
test('a staging tree from before this cleanup existed is kept and reported', async t => {
  const root = workRoot(t)
  const legacy = join(root, 'tlda-preview-integration-1793621581263-401')
  const legacyKept = join(root, 'tlda-preview-integration-1793678108858-402')
  for (const dir of [legacy, legacyKept]) {
    mkdirSync(join(dir, 'linked'), { recursive: true })
    writeFileSync(join(dir, 'linked', 'staged.txt'), 'staged by the old code\n')
  }
  const lines = []

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: line => lines.push(line) }), [],
    'nothing is reclaimed, because nothing records whether these were abandoned or kept')
  assert.equal(existsSync(legacy), true)
  assert.equal(existsSync(legacyKept), true)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /left 2 staging directories in place: created before this cleanup existed/)
  assert.match(lines[0], /tlda-preview-integration-1793621581263-401/)
  assert.match(lines[0], /tlda-preview-integration-1793678108858-402/)
})

test('a tree this mechanism managed is still reclaimed while a legacy tree beside it is kept', async t => {
  const root = workRoot(t)
  const legacy = join(root, 'tlda-preview-integration-1793621581263-403')
  mkdirSync(legacy, { recursive: true })
  const stranded = await strandedByKill(root)
  expireClaim(stranded)

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [stranded])
  assert.equal(existsSync(stranded), false, 'the managed, unowned tree is reclaimed')
  assert.equal(existsSync(previewWorkDirClaimPath(stranded)), false, 'and so is its stale claim')
  assert.equal(existsSync(legacy), true, 'the legacy tree beside it is untouched')
})
