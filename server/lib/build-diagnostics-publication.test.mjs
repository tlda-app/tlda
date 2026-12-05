import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { publishBuildDiagnostics } from './build-dispatch.mjs'
import { closeProjectStore, createProject, extractBuildErrors, initProjectStore, projectDir } from './project-store.mjs'

// A failed build's instance: it has a log explaining the failure, and it also
// has the half-built source/output that must NOT reach the live project.
function failedInstance(root, name) {
  const project = join(root, name)
  mkdirSync(join(project, 'source'), { recursive: true })
  mkdirSync(join(project, 'output'), { recursive: true })
  mkdirSync(join(project, 'build-cache'), { recursive: true })
  writeFileSync(join(project, 'source', 'main.tex'), 'broken source')
  writeFileSync(join(project, 'output', 'artifact.txt'), 'broken artifact')
  writeFileSync(join(project, 'build-cache', 'cache.txt'), 'broken cache')
  writeFileSync(join(project, 'latex.log'), '! Undefined control sequence.\nl.5 \\undefinedcommand\n')
  writeFileSync(join(project, 'build.log'), '[build] LaTeX produced 1 error(s)\n')
  return project
}

test('a new failure without a LaTeX log cannot report a previous attempt\'s TeX errors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-early-diagnostics-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'paper', documentRoots: ['main.tex'] })
  const live = projectDir('paper')
  writeFileSync(join(live, 'latex.log'), '! Old failure\nl.3 old\n')
  assert.match((await extractBuildErrors('paper')).errors[0].message, /Old failure/)
  publishBuildDiagnostics('paper', null, 'could not materialize source revision')
  const current = await extractBuildErrors('paper')
  assert.equal(current.logMissing, false)
  assert.deepEqual(current.errors, [{ message: 'could not materialize source revision' }])

  // A worker already published this attempt's TeX log; an outer failure must
  // preserve it, including when the final IPC failure arrives without an instance.
  writeFileSync(join(live, 'latex.log'), '! Current failure\nl.4 current\n')
  publishBuildDiagnostics('paper', null, 'outer failure', { alreadyPublished: true })
  assert.match((await extractBuildErrors('paper')).errors[0].message, /Current failure/)
})

for (const obstruction of ['directory', 'permissions']) {
  test(`failed stale-log removal (${obstruction}) preserves the root failure and excludes old TeX errors`, async t => {
    if (obstruction === 'permissions' && (process.getuid?.() === 0 || process.platform === 'win32')) {
      t.skip('requires POSIX permission enforcement for an unprivileged user')
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'tlda-stale-log-removal-'))
    await initProjectStore(root)
    createProject({ name: 'paper', documentRoots: ['main.tex'] })
    const live = projectDir('paper')
    t.after(async () => {
      chmodSync(live, 0o755)
      await closeProjectStore()
      rmSync(root, { recursive: true, force: true })
    })
    writeFileSync(join(live, 'build.log'), '[build] old pipeline failure\n')
    if (obstruction === 'directory') mkdirSync(join(live, 'latex.log'))
    else {
      writeFileSync(join(live, 'latex.log'), '! Old TeX failure\n')
      chmodSync(live, 0o555) // Existing build.log remains writable; unlink cannot succeed.
    }
    const result = publishBuildDiagnostics('paper', null, 'new source materialization failure')
    assert.equal(result.wrote, 'build.log')
    const current = await extractBuildErrors('paper')
    assert.equal(current.errors[0].message, 'new source materialization failure')
    assert.ok(current.errors.some(error => error.message.startsWith('Could not remove retained latex.log;')))
    assert.ok(current.errors.every(error => !error.message.includes('Old TeX failure')))
    assert.equal(existsSync(join(live, 'latex.log')), true)
    chmodSync(live, 0o755)
    rmSync(join(live, 'latex.log'), { recursive: true, force: true })
    const instance = join(root, 'next-instance')
    mkdirSync(instance)
    writeFileSync(join(instance, 'latex.log'), '! Current TeX failure\n')
    writeFileSync(join(instance, 'build.log'), '[build] current pipeline failure\n')
    publishBuildDiagnostics('paper', instance)
    assert.match((await extractBuildErrors('paper')).errors[0].message, /Current TeX failure/)
  })
}

test('a failed build hands over its diagnostics and none of its artifacts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-diag-live-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-diag-instance-'))
  const name = 'paper'
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
    rmSync(instanceRoot, { recursive: true, force: true })
  })
  createProject({ name, documentRoots: ['main.tex'] })

  // The last GOOD render, already published. A failed build must not touch it.
  const live = projectDir(name)
  mkdirSync(join(live, 'output'), { recursive: true })
  writeFileSync(join(live, 'source', 'main.tex'), 'good source')
  writeFileSync(join(live, 'output', 'artifact.txt'), 'good artifact')

  const instanceProject = failedInstance(instanceRoot, name)
  const { copied } = publishBuildDiagnostics(name, instanceProject)

  // The explanation crossed.
  assert.deepEqual(copied.sort(), ['build.log', 'latex.log'])
  assert.match(readFileSync(join(live, 'latex.log'), 'utf8'), /Undefined control sequence/)
  assert.match(readFileSync(join(live, 'build.log'), 'utf8'), /1 error\(s\)/)

  // The broken render did NOT. This is the property the build transaction
  // exists for: a failed build keeps the last successful render published.
  assert.equal(readFileSync(join(live, 'source', 'main.tex'), 'utf8'), 'good source')
  assert.equal(readFileSync(join(live, 'output', 'artifact.txt'), 'utf8'), 'good artifact')
  assert.equal(existsSync(join(live, 'build-cache')), false)
})

test('a good build afterwards clears the failed build errors and keeps its own render', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-diag-recover-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-diag-recover-instance-'))
  const name = 'paper'
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
    rmSync(instanceRoot, { recursive: true, force: true })
  })
  createProject({ name, documentRoots: ['main.tex'] })
  const live = projectDir(name)
  mkdirSync(join(live, 'output'), { recursive: true })
  writeFileSync(join(live, 'output', 'artifact.txt'), 'good artifact')

  // Fail first, so the live project is carrying a failure's log.
  publishBuildDiagnostics(name, failedInstance(instanceRoot, name))
  const { extractBuildErrors } = await import('./project-store.mjs')
  const failed = await extractBuildErrors(name)
  assert.equal(failed.logMissing, false)
  assert.equal(failed.errors.length, 1)

  // Then a clean build publishes its own log over it. This is the direction
  // that matters for a user: errors must not survive the build that fixed them.
  const goodInstance = join(instanceRoot, 'good', name)
  mkdirSync(goodInstance, { recursive: true })
  writeFileSync(join(goodInstance, 'latex.log'), 'Output written on main.dvi (1 page).\n')
  writeFileSync(join(goodInstance, 'build.log'), '[build] ok\n')
  publishBuildDiagnostics(name, goodInstance)

  const recovered = await extractBuildErrors(name)
  assert.equal(recovered.logMissing, false)
  assert.deepEqual(recovered.errors, [])
  // ...and the render it had is untouched by any of this.
  assert.equal(readFileSync(join(live, 'output', 'artifact.txt'), 'utf8'), 'good artifact')
})
