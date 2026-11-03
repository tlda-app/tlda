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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import {
  PREVIEW_WORKDIR_KEPT_MARKER, PREVIEW_WORKDIR_MANAGED_SUFFIX, PREVIEW_WORKDIR_STALE_MS,
  claimPreviewWorkDir, previewWorkDirClaimPath, sweepPreviewWorkDirs,
} from './preview-integration.mjs'

const here = dirname(fileURLToPath(import.meta.url))

function workRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-workdir-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function stagingDirs(root) {
  return readdirSync(root).filter(name => /^tlda-preview-integration-\d+-\d+(\.managed)?$/.test(name)).sort()
}

/**
 * Kill a child after it stages bytes and starts waiting, before cleanup.
 * SIGTERM removes its lock via signal-exit; SIGKILL leaves the lock stale.
 */
function strandedByKill(root, { signal = 'SIGKILL', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(here, 'preview-integration-workdir.claim-child.mjs'), root], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    child.stdout.on('data', chunk => {
      out += chunk
      if (!out.includes('\n')) return
      const workDir = out.split('\n')[0]
      child.kill(signal)
      child.on('exit', (code, exitSignal) => {
        if (exitSignal !== signal) return reject(new Error(`the claim holder exited ${code}/${exitSignal} instead of on ${signal}`))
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
  const kept = await strandedByKill(root, { env: { TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR: '1' } })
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
    // This concurrent trial does not prove claim-before-mkdir ordering: it
    // does not reliably interleave into that window. The source takes the
    // claim first so a managed tree is never briefly unprotected. The next
    // tests separately exercise a claim before its tree and legacy trees.
    assert.deepEqual(lines.filter(line => line.includes(claimed.workDir)), [],
      `attempt ${attempt}: the sweep did not report the claimed tree as unmanaged`)
    await claimed.release()
  }
})

test('a sweep in the window before the tree exists leaves the claim alone', async t => {
  const root = workRoot(t)
  // The state a run is in between taking its claim and creating its tree.
  const workDir = join(root, `tlda-preview-integration-${Date.now()}-1${PREVIEW_WORKDIR_MANAGED_SUFFIX}`)
  // onCompromised, because this test's own sweep may remove the lock from
  // under proper-lockfile's mtime updater, whose default handler throws out of
  // a timer and fails the whole file rather than this test.
  const release = await lockfile.lock(workDir, {
    realpath: false, stale: PREVIEW_WORKDIR_STALE_MS, update: 15000, onCompromised: () => {},
  })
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
  const workDir = join(root, `tlda-preview-integration-${Date.now()}-2${PREVIEW_WORKDIR_MANAGED_SUFFIX}`)
  const release = await lockfile.lock(workDir, {
    realpath: false, stale: PREVIEW_WORKDIR_STALE_MS, update: 15000, onCompromised: () => {},
  })
  // The sweep below removes this stale claim, so stop its updater afterwards.
  t.after(() => release().catch(() => {}))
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
  // Observe a staged file disappearing before sending the signal, then require
  // both removed and surviving staged files after exit. This pins the kill to
  // partial recursive deletion, rather than the window before cleanup starts.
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
      let poll
      child.stdout.on('data', chunk => {
        out += chunk
        if (poll || !out.includes('\n')) return
        const workDir = out.split('\n')[0]
        poll = setInterval(() => {
          if (existsSync(workDir) && !existsSync(join(workDir, 'linked', 'd0', 'f0'))) child.kill('SIGKILL')
        }, 1)
      })
      child.on('error', reject)
      child.on('exit', (code, signal) => {
        clearInterval(poll)
        resolve({ workDir: out.split('\n')[0], cleaned: out.includes('cleaned'), code, signal })
      })
    })
    const left = readdirSync(root)
    if (outcome.cleaned || left.length === 0) continue
    assert.equal(outcome.signal, 'SIGKILL', 'the owner actually died on SIGKILL')
    if (!existsSync(outcome.workDir)) continue
    const remainingFiles = readdirSync(outcome.workDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length
    if (remainingFiles === 0) continue
    assert.ok(remainingFiles < 2400, 'recursive deletion removed some of the 2400 staged files before the kill')
    remnant = { ...outcome, left }
  }
  assert.ok(remnant, 'observed a cleanup interrupted part-way')
  assert.ok(remnant.left.some(name => name.endsWith(PREVIEW_WORKDIR_MANAGED_SUFFIX)),
    `the remnant ${JSON.stringify(remnant.left)} still carries this mechanism's name`)

  // The next run reclaims it. Any claim the dead owner still held is stale.
  if (existsSync(previewWorkDirClaimPath(remnant.workDir))) expireClaim(remnant.workDir)
  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.notDeepEqual(swept, [], 'the interrupted cleanup left something the sweep reclaimed')
  assert.deepEqual(readdirSync(root), [], 'nothing is left under the work root')
})

test('a kept directory survives its own run releasing it, and the sweep', async t => {
  const root = workRoot(t)
  process.env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR = '1'
  t.after(() => { delete process.env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR })
  const claimed = await claimPreviewWorkDir(root, { log: () => {} })

  await claimed.release()
  assert.equal(existsSync(claimed.workDir), true, 'the kept tree is still there after its run released it')
  assert.equal(existsSync(join(claimed.workDir, PREVIEW_WORKDIR_KEPT_MARKER)), true)
  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [])
  assert.equal(existsSync(claimed.workDir), true)
})

/**
 * A failed removal must leave the tree identifiable even after release()
 * drops its liveness claim. Restoring permission then lets the real sweep
 * demonstrate recovery from that state without relying on a stale lock.
 */
test('a removal that fails leaves a tree the next run still reclaims', async t => {
  const root = workRoot(t)
  const claimed = await claimPreviewWorkDir(root, { log: () => {} })
  const stuck = join(claimed.workDir, 'linked', 'stuck')
  mkdirSync(stuck, { recursive: true })
  writeFileSync(join(stuck, 'held.txt'), 'bytes that cannot be unlinked\n')
  chmodSync(stuck, 0o500)
  t.after(() => { try { chmodSync(stuck, 0o700) } catch { /* already gone */ } })
  const lines = []

  await claimed.release()

  assert.equal(existsSync(claimed.workDir), true, 'the tree the failed removal left behind is still on disk')
  assert.equal(claimed.workDir.endsWith(PREVIEW_WORKDIR_MANAGED_SUFFIX), true,
    'and its own name still records that this mechanism created it')
  chmodSync(stuck, 0o700)

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: line => lines.push(line) }), [claimed.workDir],
    'so the next run reclaims it, with no claim left to consult')
  assert.deepEqual(readdirSync(root), [])
})

/**
 * The interruption that matters most, and the one every earlier test here
 * missed: an ordinary supervisor stop.
 *
 * `proper-lockfile` registers a `signal-exit` handler that `rmdirSync`s every
 * held lock, and SIGTERM is in `signal-exit`'s signal list, so a SIGTERM leaves
 * the staging tree on disk with its claim GONE rather than stale. Were the
 * record of management carried by the claim, that tree would be
 * indistinguishable from one predating this mechanism and preserved forever —
 * the mechanism would work for the rarer SIGKILL and fail for the common stop.
 */
test('a tree stranded by SIGTERM is reclaimed, though SIGTERM removes its claim', async t => {
  const root = workRoot(t)
  const stranded = await strandedByKill(root, { signal: 'SIGTERM' })
  assert.equal(existsSync(stranded), true, 'the tree survives the stop')
  assert.equal(existsSync(previewWorkDirClaimPath(stranded)), false,
    "and its claim does not: proper-lockfile's signal-exit handler removed it")

  const swept = await sweepPreviewWorkDirs(root, { log: () => {} })
  assert.deepEqual(swept, [stranded], 'the next run reclaims it on the record in its name')
  assert.deepEqual(readdirSync(root), [])
})

test('a kept tree stranded by SIGTERM is still kept, with no claim left either', async t => {
  const root = workRoot(t)
  const kept = await strandedByKill(root, { signal: 'SIGTERM', env: { TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR: '1' } })
  assert.equal(existsSync(join(kept, PREVIEW_WORKDIR_KEPT_MARKER)), true)
  assert.equal(existsSync(previewWorkDirClaimPath(kept)), false, 'SIGTERM removed the claim here too')

  assert.deepEqual(await sweepPreviewWorkDirs(root, { log: () => {} }), [],
    'the keep marker is read before any claim, so retention does not depend on one')
  assert.equal(existsSync(kept), true)
})
