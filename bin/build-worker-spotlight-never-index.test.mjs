import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  SPOTLIGHT_NEVER_INDEX_FILE,
  ensureSpotlightNeverIndex,
  markBuildWorkerRootsNeverIndex,
} from './build-worker.mjs'

test('markBuildWorkerRootsNeverIndex writes .metadata_never_index in cache/instance roots without polluting source/, output/, or system tmpdir', t => {
  const root = mkdtempSync(join(tmpdir(), 'spotlight-never-index-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const executorCache = join(root, 'executor-cache')
  const rsyncInstances = join(executorCache, 'rsync-instances')
  const liveProject = join(executorCache, 'qtm285-book')
  const liveSource = join(liveProject, 'source')
  const liveOutput = join(liveProject, 'output')

  const tempParent = join(root, 'system-tmp')
  const instanceRoot = join(tempParent, 'tlda-build-instance-abc123')
  const instanceProject = join(instanceRoot, 'project')
  const instanceSource = join(instanceProject, 'source')
  const instanceOutput = join(instanceProject, 'output')

  const rsyncInstanceRoot = join(rsyncInstances, 'inst-999')

  for (const d of [rsyncInstances, liveSource, liveOutput, instanceSource, instanceOutput, rsyncInstanceRoot]) {
    mkdirSync(d, { recursive: true })
  }

  markBuildWorkerRootsNeverIndex({
    projectsDir: executorCache,
    liveProject,
    instanceRoot,
    instanceProject,
  })

  // Cache root, rsync-instances, liveProject, instanceRoot, and instanceProject MUST carry .metadata_never_index
  for (const expectedDir of [executorCache, rsyncInstances, liveProject, instanceRoot, instanceProject]) {
    assert.equal(
      existsSync(join(expectedDir, SPOTLIGHT_NEVER_INDEX_FILE)),
      true,
      `expected ${SPOTLIGHT_NEVER_INDEX_FILE} in ${expectedDir}`,
    )
  }

  // Counterfactual: system-tmp parent, git source/, and published output/ MUST NOT receive .metadata_never_index
  for (const forbiddenDir of [tempParent, liveSource, liveOutput, instanceSource, instanceOutput]) {
    assert.equal(
      existsSync(join(forbiddenDir, SPOTLIGHT_NEVER_INDEX_FILE)),
      false,
      `must not write ${SPOTLIGHT_NEVER_INDEX_FILE} into ${forbiddenDir}`,
    )
  }

  // Non-existent directories return false without creating directories or throwing
  assert.equal(ensureSpotlightNeverIndex(join(root, 'does-not-exist')), false)
  assert.equal(existsSync(join(root, 'does-not-exist')), false)
})
