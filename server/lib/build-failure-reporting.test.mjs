import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { reportBuildFailure, setBuildReporter } from './build-runner.mjs'
import { buildDocument } from './build-document.mjs'
import { closeProjectStore, createProject, initProjectStore, projectDir, updateProject } from './project-store.mjs'

test('failed-build reporting reaches the reader signal and conversation event', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-failure-report-'))
  await initProjectStore(root)
  createProject({ name: 'failed-project', documentRoots: ['main.tex'] })
  const priorSuccess = '2026-01-01T10:00:00.000Z'
  const failedAttempt = '2026-01-01T11:00:00.000Z'
  await updateProject('failed-project', { lastBuild: failedAttempt, lastBuildSuccess: priorSuccess })
  mkdirSync(projectDir('failed-project'), { recursive: true })
  writeFileSync(join(projectDir('failed-project'), 'latex.log'), '! Undefined control sequence.\nl.4 \\pr\n')
  writeFileSync(join(projectDir('failed-project'), 'build.log'), '[build] LaTeX produced 1 error(s)\n')

  const calls = []
  setBuildReporter({
    broadcastSignal: (...args) => { calls.push(['broadcastSignal', ...args]) },
    writeSentinel: (...args) => { calls.push(['writeSentinel', ...args]); return { skipped: false } },
    emitGlobalEvent: (...args) => { calls.push(['emitGlobalEvent', ...args]) },
  })
  t.after(async () => {
    setBuildReporter(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  await reportBuildFailure('failed-project', 'LaTeX produced 1 error(s)', 'bad-revision', 2)
  await new Promise(resolve => setImmediate(resolve))

  const status = calls.find(call => call[0] === 'broadcastSignal' && call[2] === 'signal:build-status')
  assert.equal(status?.[1], 'doc-failed-project')
  assert.match(status?.[3]?.errors?.[0]?.message || '', /Undefined control sequence/)

  const progress = calls.find(call => call[0] === 'broadcastSignal' && call[2] === 'signal:build-progress')
  assert.equal(progress?.[3]?.phase, 'failed')

  const card = calls.find(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
  assert.equal(card?.[2]?.buildFailed, 'LaTeX produced 1 error(s)')
  assert.equal(card?.[2]?.lastBuildSuccess, priorSuccess)
  assert.match(card?.[2]?.errors?.[0]?.message || '', /Undefined control sequence/)

  const sentinel = calls.find(call => call[0] === 'writeSentinel')
  assert.equal(sentinel?.[2]?.sourceRevision, 'bad-revision')
  assert.match(sentinel?.[2]?.errorsJson || '', /Undefined control sequence/)

  // The queue's settle path reports again after the worker; it records the
  // status but sends no second card.
  calls.length = 0
  await reportBuildFailure('failed-project', 'LaTeX produced 1 error(s)', 'bad-revision', 2, { alreadyReported: true })
  assert.equal(calls.filter(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card').length, 0)
  assert.ok(calls.some(call => call[0] === 'writeSentinel'), 'the status is still recorded')

  calls.length = 0
  const rootFailures = [
    { root: 'homework/one.qmd', error: 'missing generator one.py' },
    { root: 'homework/two.qmd', error: 'missing filter two.lua' },
  ]
  await reportBuildFailure('failed-project', 'Two roots failed', 'partial-revision', 3, {
    rootFailures, publishedRoots: ['decks/deck.qmd'],
  })
  const cards = calls.filter(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
  assert.equal(cards.length, 2)
  for (const [index, card] of cards.entries()) {
    assert.deepEqual(card[2].errors, [{ file: rootFailures[index].root, message: rootFailures[index].error }])
    assert.match(card[2].buildFailed, /Successful roots published: decks\/deck.qmd/)
    assert.equal(card[2].lastBuildSuccess, null, 'do not claim all pages still serve the previous version')
  }
  const partialSentinel = calls.find(call => call[0] === 'writeSentinel')
  assert.equal(JSON.parse(partialSentinel[2].errorsJson).length, 2)

  const versionCalls = []
  const completions = []
  const partial = { ok: false, rootFailures, publishedRoots: ['decks/deck.qmd'], manifest: { pages: [] } }
  const services = {
    adapter: { id: 'test-adapter', build: async () => partial },
    versioner: async details => versionCalls.push(details),
    finalizer: async () => {},
    completer: (...args) => completions.push(args),
  }
  const document = await buildDocument({}, { name: 'failed-project', sourceRevision: 'partial-revision' }, services)
  assert.deepEqual(document.rootFailures, rootFailures, 'the worker receives the root failures')
  assert.deepEqual(document.publishedRoots, ['decks/deck.qmd'])
  assert.equal(versionCalls[0].emitSuccessCard, false)
  assert.equal(completions.length, 0)
  await buildDocument({}, { name: 'failed-project' }, {
    ...services, adapter: { id: 'test-adapter', build: async () => ({ manifest: { pages: [] } }) },
  })
  assert.equal(versionCalls[1].emitSuccessCard, undefined, 'successful builds retain their normal card')
  assert.equal(completions.length, 1)

  for (const unknownSuccess of [null, '']) {
    await updateProject('failed-project', { lastBuildSuccess: unknownSuccess })
    calls.length = 0
    await reportBuildFailure('failed-project', 'LaTeX produced 1 error(s)', 'bad-revision', 2)
    const unknownCard = calls.find(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
    assert.equal(unknownCard?.[2]?.lastBuildSuccess, null)
  }
})
