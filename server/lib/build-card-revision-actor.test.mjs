import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { reportBuildFailure, setBuildReporter } from './build-runner.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { formatActorTrailers } from '../../shared/revision-actor-trailers.mjs'

// 2026-11-11 00:35Z: a quick LaTeX failure's card went out with no saver,
// because the project's lastEditedBy is written by an admission message that
// arrived after the build failed. The revision's own actor trailer, written
// when it was committed, names the saver; the card reads it first.
test("a failed build's card names the saver from the revision it built", async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-card-revision-actor-'))
  const calls = []
  await initProjectStore(root)
  setBuildReporter({
    broadcastSignal: () => {}, putShape: () => {}, updateShape: () => {}, writeSentinel: () => {},
    updateProject: async () => {}, recordRevisionPhase: async () => {},
    emitGlobalEvent: (...args) => { calls.push(args) },
  })
  t.after(async () => {
    setBuildReporter(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'paper', documentRoots: ['main.tex'] })
  const git = await (await sourceLifecycleStore('paper')).gitRepository()
  const revision = await git.acceptRevision({
    project: 'paper', files: [{ path: 'main.tex', content: '\\undefined' }],
    message: `tlda settled edit cluster\n\n${formatActorTrailers({ actor: 'fleet:saver', daemon: 'mini:testing' })}`,
  })
  await reportBuildFailure('paper', 'LaTeX produced 1 error(s)', revision, 1)
  const card = calls.find(([type]) => type === 'build-card')
  assert.equal(card?.[1]?.editedBy, 'fleet:saver')
})
