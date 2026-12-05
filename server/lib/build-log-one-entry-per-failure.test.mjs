/**
 * One failed render lists its reason once, not once plus a copy that carries
 * the build worker's own stack.
 *
 * A render failure's reason ends in "Its last output was:", which makes the log
 * reader keep every untagged line after it. The worker's JS stack was joined to
 * the reason with a bare newline, so it was kept too, and the failure listed a
 * second, longer entry. The log is laid out here as a failed quarto build
 * writes it: the instance's own `[build]` reason, its `full stderr`, then the
 * diagnostics block `publishBuildDiagnostics` appends.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  closeProjectStore,
  createProject,
  extractBuildErrors,
  initProjectStore,
} from './project-store.mjs'
import { publishBuildDiagnostics } from './build-dispatch.mjs'
import { reasonWithStack } from './child-output.mjs'

const reason = '[quarto] probe.qmd: exited with status 1. Its last output was:\nstderr:\nERROR: Unsupported project type tlda'
const stack = `Error: ${reason}\n    at compileQuartoRoot (file:///x/server/lib/build-quarto-root.mjs:165:21)`

async function errorsFor(diagnostic) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-one-entry-'))
  await initProjectStore(root)
  try {
    createProject({ name: 'probe', documentRoots: [{ path: 'probe.qmd', format: 'qmd' }] })
    const instance = join(root, 'private-instance', 'probe')
    mkdirSync(instance, { recursive: true })
    writeFileSync(join(instance, 'build.log'),
      `[build] ${reason}\n[build] full stderr:\nERROR: Unsupported project type tlda\n`)
    publishBuildDiagnostics('probe', instance, diagnostic)
    return (await extractBuildErrors('probe')).errors.map(e => e.message)
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

test('the stack is kept out of the error list and the reason is listed identically', async () => {
  const errors = await errorsFor(reasonWithStack(reason, stack))
  assert.equal(errors.length, 3)
  assert.equal(errors[2], errors[0], 'the repeated reason is an exact copy, which the pill collapses')
  assert.ok(errors.every(e => !e.includes('build-quarto-root.mjs')), 'no worker stack frame in any entry')
})

test('the instrument sees the defect: a bare-newline join lists the stack inside the reason', async () => {
  const errors = await errorsFor(`${reason}\n${stack}`)
  assert.ok(errors.some(e => e.includes('build-quarto-root.mjs')))
  assert.notEqual(errors[2], errors[0])
})
