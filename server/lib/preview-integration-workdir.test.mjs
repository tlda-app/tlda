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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import {
  PREVIEW_WORKDIR_DISCARDED_SUFFIX, PREVIEW_WORKDIR_KEPT_MARKER, PREVIEW_WORKDIR_STALE_MS,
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

/**
 * Cleanup is itself interruptible, so the evidence that a tree is this
 * mechanism's has to outlive the removal. Drop the claim first and an
 * interruption mid-removal leaves a partially deleted tree with neither claim
 * nor marker, which the unmanaged rule must then preserve — the leak, moved
 * into the cleanup.
 */
test('a cleanup interrupted by SIGKILL leaves a remnant the next run reclaims', async t => {
  // WHAT THIS TEST DOES NOT ESTABLISH: it does not pin which part of the
  // cleanup was interrupted, and it does not discriminate the ordering.
  // Reversing release() to drop the claim before removing leaves it green,
  // because the kill lands while the claim is still on disk and the assertion
  // below accepts a surviving claim as evidence. The ordering is established by
  // the removal-failure test that follows, which needs no timing at all.
  const root = workRoot(t)
  let remnant = null
  let attempts = 0
  // Kill during the deletion. If the removal wins the race the child prints
  // "cleaned" and there is nothing to assert, so retry rather than pass
  // vacuously on a run that never observed the interrupted state.
  while (!remnant && attempts++ < 20) {
    const outcome = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(here, 'preview-integration-workdir.cleanup-child.mjs'), root], {
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      let out = ''
      child.stdout.on('data', chunk => {
        out += chunk
        if (out.split('\n').length === 2 && !out.includes('cleaned')) child.kill('SIGKILL')
      })
      child.on('error', reject)
      child.on('exit', () => resolve({ workDir: out.split('\n')[0], cleaned: out.includes('cleaned') }))
    })
    const left = readdirSync(root)
    if (outcome.cleaned || left.length === 0) continue
    remnant = { ...outcome, left }
  }
  assert.ok(remnant, 'observed a cleanup interrupted part-way')
  assert.ok(remnant.left.some(name => name.endsWith(PREVIEW_WORKDIR_DISCARDED_SUFFIX))
    || existsSync(previewWorkDirClaimPath(remnant.workDir)),
  `the remnant ${JSON.stringify(remnant.left)} carries evidence that this mechanism owned it`)

  // The next run reclaims it. Any claim the dead owner still held is stale.
  if (existsSync(previewWorkDirClaimPath(remnant.workDir))) expireClaim(remnant.workDir)
  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.notDeepEqual(swept, [], 'the interrupted cleanup left something the sweep reclaimed')
  assert.deepEqual(readdirSync(root), [], 'nothing is left under the work root')
})

test('a tree marked for discard is reclaimed without consulting a claim', async t => {
  const root = workRoot(t)
  const discarded = join(root, `tlda-preview-integration-${Date.now()}-3${PREVIEW_WORKDIR_DISCARDED_SUFFIX}`)
  mkdirSync(join(discarded, 'linked'), { recursive: true })
  writeFileSync(join(discarded, 'linked', 'staged.txt'), 'half-removed bytes\n')
  assert.equal(existsSync(previewWorkDirClaimPath(discarded)), false, 'it carries no claim')

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [discarded])
  assert.deepEqual(readdirSync(root), [])
})

test('a kept directory is never marked for discard or removed', async t => {
  const root = workRoot(t)
  process.env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR = '1'
  t.after(() => { delete process.env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR })
  const claimed = await claimPreviewWorkDir(root, { log: () => {} })

  await claimed.release()
  assert.equal(existsSync(claimed.workDir), true, 'the kept tree is still there after its run released it')
  assert.equal(existsSync(join(claimed.workDir, PREVIEW_WORKDIR_KEPT_MARKER)), true)
  assert.equal(existsSync(`${claimed.workDir}${PREVIEW_WORKDIR_DISCARDED_SUFFIX}`), false, 'and was never marked for discard')
  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [])
  assert.equal(existsSync(claimed.workDir), true)
})

/**
 * The discriminating control for the ordering, with no timing in it.
 *
 * A removal that cannot complete leaves the same shape an interruption
 * mid-removal does: the tree still on disk, after cleanup began. Make the
 * removal fail and the ordering becomes directly observable — the tree is
 * either already marked as this mechanism's to discard, or it is a bare tree
 * that nothing distinguishes from one predating this mechanism, which the
 * sweep must then preserve forever.
 *
 * No sweep-side rule can recover from that second state, because it is
 * genuinely indistinguishable from a legacy tree. That is why the fix has to
 * keep the evidence on the producing side.
 */
test('a removal that fails leaves the tree marked for discard, not bare', async t => {
  const root = workRoot(t)
  const claimed = await claimPreviewWorkDir(root, { log: () => {} })
  const stuck = join(claimed.workDir, 'linked', 'stuck')
  mkdirSync(stuck, { recursive: true })
  writeFileSync(join(stuck, 'held.txt'), 'bytes that cannot be unlinked\n')
  chmodSync(stuck, 0o500)
  t.after(() => { try { chmodSync(stuck, 0o700) } catch { /* already gone */ } })
  const lines = []

  await claimed.release()

  const left = readdirSync(root).sort()
  assert.deepEqual(left.filter(name => !name.endsWith('.lock')),
    [`${claimed.workDir.split('/').pop()}${PREVIEW_WORKDIR_DISCARDED_SUFFIX}`],
    'the tree the failed removal left behind carries the discard mark')
  assert.equal(existsSync(claimed.workDir), false, 'and is no longer under its original name')

  // And a later sweep reclaims it without consulting a claim, once it can.
  chmodSync(join(root, left.find(name => name.endsWith(PREVIEW_WORKDIR_DISCARDED_SUFFIX)), 'linked', 'stuck'), 0o700)
  const swept = await sweepPreviewWorkDirs(root, { log: line => lines.push(line) })
  assert.deepEqual(swept.map(dir => dir.split('/').pop()),
    [`${claimed.workDir.split('/').pop()}${PREVIEW_WORKDIR_DISCARDED_SUFFIX}`])
  assert.deepEqual(readdirSync(root).filter(name => !name.endsWith('.lock')), [])
})
