// cache-failure-notify.test.mjs — cache failures notify, others stay silent.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { reportBuildFailure, setBuildReporter, setCacheFailureNotifier } from './build-runner.mjs'
import { closeProjectStore, createProject, initProjectStore, projectDir, updateProject } from './project-store.mjs'

const DECK_ERROR = `Error in get(name, envir = knit_global(), mode = mode, inherits = FALSE) :
  object '.deck_cache/revealjs/unnamed-chunk-1_54d4563f2c3103de50e479545da185d3' of mode 'character' was not found
Quitting from deck.qmd:12-28 [unnamed-chunk-1]
Execution halted`

async function fixture(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-cache-failure-notify-'))
  await initProjectStore(root)
  createProject({ name, documentRoots: ['deck.qmd'] })
  mkdirSync(projectDir(name), { recursive: true })
  writeFileSync(join(projectDir(name), 'build.log'), '[build] quarto failed\n')
  setBuildReporter({
    broadcastSignal: () => {},
    writeSentinel: () => ({ skipped: false }),
    emitGlobalEvent: () => {},
  })
  t.after(async () => {
    setBuildReporter(null)
    setCacheFailureNotifier(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

test('cache failure notifies with the triggering agent attached', async t => {
  await fixture(t, 'cache-project')
  await updateProject('cache-project', { lastEditedBy: 'agent-x', lastEditedByAt: Date.now() })
  const calls = []
  setCacheFailureNotifier(async payload => { calls.push(payload) })
  await reportBuildFailure('cache-project', DECK_ERROR, 'rev-1', 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].project, 'cache-project')
  assert.equal(calls[0].triggeredBy, 'agent-x')
  assert.match(calls[0].excerpt, /knit_global/)
})

test('non-cache failure does not notify', async t => {
  await fixture(t, 'plain-project')
  await updateProject('plain-project', { lastEditedBy: 'agent-x', lastEditedByAt: Date.now() })
  const calls = []
  setCacheFailureNotifier(async payload => { calls.push(payload) })
  await reportBuildFailure('plain-project', 'Error in library(nonexistent): no such package\nExecution halted', 'rev-1', 1)
  assert.equal(calls.length, 0)
})

test('no notifier wired notifies nothing and throws nothing', async t => {
  await fixture(t, 'unwired-project')
  await reportBuildFailure('unwired-project', DECK_ERROR, 'rev-1', 1)
})
