import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuildQueue } from './build-queue.mjs'
import { createDispatcherWithOptions } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './project-revision-status.mjs'
import { buildCardMetadata } from './build-timings.mjs'
import { convertChatEvent } from '../../src/fleet/convert-chat-event.mjs'
import { chatCardMarkdown } from '../../src/fleet/chat-card-markdown.mjs'
import { formatActorTrailers } from '../../shared/revision-actor-trailers.mjs'

test('cancel reports only the addressed project, with actual states until worker exit', async t => {
  const workers = new Map()
  const cancelled = []
  const dispositions = []
  const queue = createBuildQueue({
    getProjectsDir: () => '/projects',
    transport: { start(job, handlers) {
      workers.set(job.sourceRevision, handlers)
      return { cancel() { cancelled.push(job.sourceRevision) } }
    } },
    recordDisposition: (job, state, result) => dispositions.push({ revision: job.sourceRevision, state, result }),
  }, { maxConcurrency: 2, stallTimeoutMs: 0, timeBudgetMs: 0 })
  t.after(() => queue.store.close())
  const submit = (project, revision) => queue.admitBuild(project, { revision, daemonId: 'daemon' })
  const running = await submit('paper', 'r1')
  await submit('other', 'other1')
  const pending = await submit('paper', 'r2')
  await submit('other', 'other2')

  const result = await queue.killBuild('paper')
  assert.deepEqual(result, [
    { id: pending.id, revision: 'r2', state: 'killed', reason: 'cancelled', action: 'cancelled' },
    { id: running.id, revision: 'r1', state: 'running', reason: null, action: 'cancel_requested' },
  ])
  assert.deepEqual(cancelled, ['r1'])
  assert.equal(queue.store.get('other', 'other1').state, 'running')
  assert.equal(queue.store.get('other', 'other2').state, 'pending')
  // A terminating renderer can report an error while exiting. The explicit
  // cancellation must retain its reason, not turn into an ordinary failure.
  workers.get('r1').onMessage({ t: 'done', ok: false, error: 'render interrupted' })
  await workers.get('r1').onExit(null, 'SIGTERM')
  assert.equal(queue.store.get('paper', 'r1').state, 'killed')
  assert.equal(queue.store.get('paper', 'r1').terminal_reason, 'cancelled')
  assert.deepEqual(dispositions.map(row => [row.revision, row.state, row.result.reason]), [
    ['r2', 'killed', 'cancelled'], ['r1', 'killed', 'cancelled'],
  ])
  assert.deepEqual(await queue.killBuild('paper'), [])
  await workers.get('other1').onExit(0)
  await workers.get('other2').onExit(0)
})

test('terminal cancellation emits one attributed cancelled card and resolves status from the queue', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-cancel-'))
  const cards = []
  let worker
  await initProjectStore(root)
  await createProject({ name: 'paper', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const lifecycle = await sourceLifecycleStore('paper')
  const git = await lifecycle.gitRepository()
  const revision = await git.acceptRevision({
    project: 'paper', files: [{ path: 'index.qmd', content: '# Paper\n' }],
    message: `edit\n\n${formatActorTrailers({ actor: 'fleet:saver', daemon: 'machine:testing' })}`,
  })
  const queue = createDispatcherWithOptions({
    start(_job, handlers) { worker = handlers; return { cancel() {} } },
  }, { sinks: { emitGlobalEvent: (type, event) => cards.push({ type, ...event }) } })
  t.after(async () => {
    queue.store.close()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const submission = await queue.admitBuild('paper', { revision, daemonId: 'machine:testing' })
  await queue.killBuild('paper')
  assert.equal(cards.length, 0, 'requesting cancellation is not terminal proof')
  await worker.onExit(null, 'SIGTERM')
  assert.equal(projectRevisionStatus(lifecycle.listRevisionLifecycles('paper')).status, 'cancelled')
  assert.equal(cards.length, 1)
  assert.equal(cards[0].type, 'build-card')
  assert.equal(cards[0].editedBy, 'fleet:saver')
  const metadata = buildCardMetadata(cards[0])
  assert.equal(metadata.buildCancelled, true)
  assert.equal(metadata.acceptSeq, submission.id)
  assert.equal(metadata.sourceRevision, revision)
  assert.equal(metadata.buildFailed, null)
  const converted = convertChatEvent({ event_type: 'chat', metadata })
  assert.equal(converted.metadata.buildCancelled, true)
  const { markdown } = chatCardMarkdown(converted, converted.metadata)
  assert.match(markdown, /Build cancelled — paper/)
  assert.doesNotMatch(markdown, /Build failed|Build `null`/)
  await worker.onExit(null, 'SIGTERM')
  await queue.killBuild('paper')
  assert.equal(cards.length, 1, 'terminal repeats emit no duplicate card')
})
