import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FAILED_AUX_DIR, retainFailedBuildAux } from './failed-build-aux.mjs'

function failedInstance(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-failed-aux-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const instanceProject = join(root, 'instance', 'paper')
  mkdirSync(join(instanceProject, 'build-cache'), { recursive: true })
  writeFileSync(join(instanceProject, 'build-cache', 'spinoff3.aux'), '\\newlabel{thm:}{}}\n')
  writeFileSync(join(instanceProject, 'build-cache', 'spinoff3.bbl'), 'not kept')
  return { projectsDir: join(root, 'executor-cache'), instanceProject }
}

test('a failed build keeps its build-cache .aux files and says where', t => {
  const { projectsDir, instanceProject } = failedInstance(t)
  const lines = []
  const kept = retainFailedBuildAux({ projectsDir, project: 'paper', revision: 'd008bbd49f96290def', instanceProject, now: Date.parse('2026-11-30T12:30:46Z'), log: line => lines.push(line) })
  assert.deepEqual(readdirSync(kept), ['spinoff3.aux'])
  assert.equal(readFileSync(join(kept, 'spinoff3.aux'), 'utf8'), '\\newlabel{thm:}{}}\n')
  assert.ok(kept.startsWith(join(projectsDir, FAILED_AUX_DIR)))
  assert.deepEqual(lines, [`[build-worker] paper d008bbd49f96290def: kept the failed build's build-cache .aux files (1) at ${kept}`])
})

test('only the newest failures are kept', t => {
  const { projectsDir, instanceProject } = failedInstance(t)
  for (let i = 0; i < 5; i++) {
    retainFailedBuildAux({ projectsDir, project: 'paper', revision: `r${i}`, instanceProject, now: Date.parse('2026-11-30T12:00:00Z') + i * 1000, keep: 3, log: () => {} })
  }
  const kept = readdirSync(join(projectsDir, FAILED_AUX_DIR)).sort()
  assert.equal(kept.length, 3)
  assert.match(kept[0], /-r2$/)
  assert.match(kept[2], /-r4$/)
})

test('an instance with no build-cache keeps nothing', t => {
  const { projectsDir } = failedInstance(t)
  assert.equal(retainFailedBuildAux({ projectsDir, project: 'paper', revision: 'r', instanceProject: join(projectsDir, 'none'), log: () => {} }), null)
  assert.equal(existsSync(join(projectsDir, FAILED_AUX_DIR)), false)
})
