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
  PREVIEW_WORKDIR_KEPT_MARKER, PREVIEW_WORKDIR_LOCK_TARGET, PREVIEW_WORKDIR_STALE_MS,
  claimPreviewWorkDir, sweepPreviewWorkDirs,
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

/** Advance the clock for the dead owner's lock rather than sleeping out the stale window. */
function expireLock(workDir) {
  const lock = join(workDir, `${PREVIEW_WORKDIR_LOCK_TARGET}.lock`)
  assert.equal(existsSync(lock), true, 'the killed owner left its lock behind')
  const past = (Date.now() - PREVIEW_WORKDIR_STALE_MS * 2) / 1000
  utimesSync(lock, past, past)
}

test('a staging directory stranded by SIGKILL is reclaimed by the next run', async t => {
  const root = workRoot(t)
  const stranded = await strandedByKill(root)
  assert.deepEqual(stagingDirs(root), [stranded.split('/').pop()], 'the kill left the staging tree behind')
  assert.equal(existsSync(join(stranded, 'linked')), true, 'with its staged contents')
  expireLock(stranded)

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
  expireLock(kept)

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
